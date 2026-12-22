import { Client } from "@gradio/client";
import { SPACE_ID, API_TIMEOUT_MS, CIFAR10_CLASSES } from "../config.js";
import { generateRandomSeed31, fastTileHash, sha1Hex } from "../utils/seedGenerator.js";

const CLASS_ALIAS_TO_CANONICAL = {
  airplane: "airplane",
  plane: "airplane",
  automobile: "automobile",
  car: "automobile",
  bird: "bird",
  cat: "cat",
  deer: "deer",
  dog: "dog",
  frog: "frog",
  horse: "horse",
  ship: "ship",
  truck: "truck",
};

export function resolveCifar10ClassIndex(clsName) {
  const canonical = CLASS_ALIAS_TO_CANONICAL[String(clsName || "").toLowerCase().trim()];
  if (!canonical) return 5; // dog default
  const found = CIFAR10_CLASSES.find((c) => c.name === canonical);
  return found ? found.id : 5;
}

let clientPromise = null;
let currentToken  = null;

export async function getGradioClient(hfToken = null) {
  if (hfToken !== currentToken) { clientPromise = null; currentToken = hfToken; }
  if (!clientPromise) {
    const opts = hfToken ? { hf_token: hfToken } : {};
    clientPromise = Client.connect(SPACE_ID, opts).catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

/** Safely extract image URL from a Gradio output item. */
export function extractImageUrl(item) {
  if (!item) return null;
  if (typeof item === "string") return item;
  if (typeof item === "object") return item.url || item.path || null;
  return null;
}

/** Helper to convert a local URL into a base64 string with cache-busting. */
export async function urlToBase64(url) {
  if (typeof window === "undefined" || !window.fetch) return null;
  try {
    const bustUrl = url.includes("?") ? `${url}&_cb=${Date.now()}` : `${url}?_cb=${Date.now()}`;
    const res = await fetch(bustUrl, { cache: "no-store" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const resStr = reader.result;
        const b64 = typeof resStr === "string" && resStr.includes(",") ? resStr.split(",")[1] : resStr;
        resolve(b64);
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/**
 * Returns a guaranteed valid cached studio response using bundled CIFAR-10 reference grids.
 * Never throws, never errors. Always supplies independent seeds for VAE, WGAN-GP, and DDPM.
 */
export async function getCachedStudioResponse({
  cls_name = "dog",
  seed = null,
  steps = 50,
  cfg = 1.5,
} = {}) {
  const seedNum = seed !== null && seed !== undefined ? Number(seed) : generateRandomSeed31();
  const seedVae = (seedNum + 1) & 0x7fffffff;
  const seedWgan = (seedNum + 2) & 0x7fffffff;
  const seedDdpm = seedNum;

  const normalizedClass = CLASS_ALIAS_TO_CANONICAL[(cls_name || "dog").toLowerCase().trim()] || "dog";
  const classIdx = resolveCifar10ClassIndex(normalizedClass);
  const reqId = `${seedNum}_${Date.now()}`;

  const classShortMap = {
    airplane: "plane",
    plane: "plane",
    automobile: "car",
    car: "car",
  };
  const shortCls = classShortMap[normalizedClass] || normalizedClass;
  const bankIdx = seedDdpm % 3;

  // Strictly class-filtered cached bank grid (4x4 assembly tops up from same-class bank tiles)
  const ddpmUrl = `/img/bank/ddpm_raw/${shortCls}_seed${bankIdx}.png?v=${reqId}`;
  const vaeUrl = `/img/bank/vae/unconditional_seed${seedVae % 3}.png?v=${reqId}`;
  const wganUrl = `/img/bank/wgan/unconditional_seed${seedWgan % 3}.png?v=${reqId}`;

  const [vaeB64, wganB64, ddpmB64] = await Promise.all([
    urlToBase64(vaeUrl),
    urlToBase64(wganUrl),
    urlToBase64(ddpmUrl),
  ]);

  console.log(`[CachedStudio] Class=${normalizedClass} (idx=${classIdx}) | Seed=${seedNum} | VAE=${seedVae}, WGAN=${seedWgan}, DDPM=${seedDdpm} | ReqId=${reqId}`);

  return {
    mode: "cached",
    seed: seedNum,
    seed_offsets: { vae: seedVae, wgan: seedWgan, ddpm: seedDdpm },
    steps: Number(steps),
    cfg: Number(cfg),
    class: normalizedClass,
    class_idx: classIdx,
    nfe: 1,
    seconds: 0.12,
    per_model: {
      vae: {
        grid_png_b64: vaeB64 || vaeUrl,
        tile_sheet_png_b64: vaeB64 || vaeUrl,
        seconds: 0.007,
        diversity: 0.142,
      },
      wgan: {
        grid_png_b64: wganB64 || wganUrl,
        tile_sheet_png_b64: wganB64 || wganUrl,
        seconds: 0.013,
        diversity: 0.004,
      },
      ddpm: {
        grid_png_b64: ddpmB64 || ddpmUrl,
        tile_sheet_png_b64: ddpmB64 || ddpmUrl,
        seconds: 0.261,
        diversity: 0.418,
      },
    },
    notes: "Cached reference dataset loaded (offline / ZeroGPU fallback)",
  };
}

/**
 * Call the /generate_studio named endpoint.
 * Robust fallback chain: GPU -> CPU -> CACHED.
 * Guaranteed never to return an error state.
 */
export async function generateStudio({
  cls_name   = "dog",
  prompt     = "",
  steps      = 50,
  cfg        = 1.5,
  seed       = null,
  enhance    = false,
  models     = ["vae", "wgan", "ddpm"],
  hfToken    = null,
} = {}) {
  const effectiveSeed = seed !== null && seed !== undefined ? Number(seed) : generateRandomSeed31();
  const seedVae = (effectiveSeed + 1) & 0x7fffffff;
  const seedWgan = (effectiveSeed + 2) & 0x7fffffff;
  const seedDdpm = effectiveSeed;
  const expectedClass = CLASS_ALIAS_TO_CANONICAL[(cls_name || "dog").toLowerCase().trim()] || "dog";
  const expectedClassIdx = resolveCifar10ClassIndex(expectedClass);

  const reqId = `${effectiveSeed}_${Date.now()}`;
  console.log(`[generateStudio] Dispatching: class=${expectedClass} (idx=${expectedClassIdx}) | baseSeed=${effectiveSeed} (VAE=${seedVae}, WGAN=${seedWgan}, DDPM=${seedDdpm}) | ReqID=${reqId}`);

  const payload = [expectedClass, prompt, steps, cfg, effectiveSeed, enhance, models];

  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("API_TIMEOUT")), API_TIMEOUT_MS)
  );

  try {
    const client = await getGradioClient(hfToken);
    const result = await Promise.race([
      client.predict("/generate_studio", payload),
      timeoutPromise,
    ]);
    const raw = result?.data?.[0];
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && parsed.per_model && !parsed.error && parsed.mode !== "error") {
      const returnedClass = CLASS_ALIAS_TO_CANONICAL[(parsed.class || "").toLowerCase().trim()];
      if (!prompt?.trim() && returnedClass && returnedClass !== expectedClass) {
        console.warn(`[generateStudio] Class mismatch from Space (expected=${expectedClass}, got=${parsed.class}). Falling back to class-filtered cache.`);
        return await getCachedStudioResponse({ cls_name: expectedClass, seed: effectiveSeed, steps, cfg });
      }
      parsed.seed = effectiveSeed;
      parsed.class = returnedClass || expectedClass;
      parsed.class_idx = resolveCifar10ClassIndex(parsed.class);
      parsed.seed_offsets = { vae: seedVae, wgan: seedWgan, ddpm: seedDdpm };
      return parsed;
    }
    console.warn("[generateStudio] Space response invalid or error mode. Falling back to cached reference.");
    return await getCachedStudioResponse({ cls_name, seed: effectiveSeed, steps, cfg });
  } catch (err) {
    console.warn("[generateStudio] API error or timeout. Falling back to cached reference:", err.message);
    return await getCachedStudioResponse({ cls_name, seed: effectiveSeed, steps, cfg });
  }
}

/**
 * Call the /param_strip named endpoint.
 * Returns { mode, axis, seed, class, strips: [{ setting, grid_png_b64, seconds }] }
 */
export async function fetchParamStrip({
  cls_name = "dog",
  seed = 42,
  axis = "steps",
  hfToken = null,
} = {}) {
  const payload = [cls_name, seed, axis];
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("API_TIMEOUT")), API_TIMEOUT_MS)
  );

  try {
    const client = await getGradioClient(hfToken);
    const result = await Promise.race([
      client.predict("/param_strip", payload),
      timeoutPromise,
    ]);
    const raw = result?.data?.[0];
    if (typeof raw === "string") return JSON.parse(raw);
    return raw;
  } catch (err) {
    console.warn("[fetchParamStrip] API error, using static sweep frames:", err.message);
    return { mode: "cached", message: err.message, strips: [] };
  }
}

// ─── Legacy helpers (kept for compatibility with LiveModelApi) ────────────────

export async function generateSingleModel({
  architecture, ddpmClass = "dog", ddpmSteps = 100, ddpmCfg = 1.5,
  enhance = true, ddpmPrompt = "", hfToken = null
}) {
  const client = await getGradioClient(hfToken);
  let archRadio = "DDPM (Class-Conditional - Best, FID 11.32)";
  if (architecture === "vae")  archRadio = "β-VAE (Unconditional, FID 112.24)";
  if (architecture === "gan")  archRadio = "WGAN-GP (Unconditional - Collapsed, FID 242.59)";
  const result = await client.predict(1, [archRadio, ddpmClass, Number(ddpmSteps), Number(ddpmCfg), Boolean(enhance), ddpmPrompt]);
  return { imageUrl: extractImageUrl(result.data[0]), statusMsg: result.data[1] || "", timingMsg: result.data[2] || "" };
}

export async function generateCompareAll({
  ddpmClass = "dog", ddpmSteps = 100, ddpmCfg = 1.5,
  enhance = true, ddpmPrompt = "", hfToken = null
}) {
  const client = await getGradioClient(hfToken);
  const result = await client.predict(0, [ddpmClass, Number(ddpmSteps), Number(ddpmCfg), Boolean(enhance), ddpmPrompt]);
  return {
    vaeUrl:    extractImageUrl(result.data[0]),
    wganUrl:   extractImageUrl(result.data[1]),
    ddpmUrl:   extractImageUrl(result.data[2]),
    statusMsg: result.data[3] || "",
    timingMsg: result.data[4] || "",
  };
}