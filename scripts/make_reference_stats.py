# Local script (Windows/Mac/Linux): creates public/data/json/reference_stats.json from CIFAR-10.
# usage: python scripts/make_reference_stats.py public/data/json
import os, sys, json, pickle, tarfile, urllib.request, numpy as np

out_dir = sys.argv[1] if len(sys.argv) > 1 else "."
work = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cifar_cache")
os.makedirs(work, exist_ok=True)
d = os.path.join(work, "cifar-10-batches-py")

if not os.path.exists(os.path.join(d, "data_batch_1")):
    tgz = os.path.join(work, "cifar-10-python.tar.gz")
    if not os.path.exists(tgz):
        url = "https://www.cs.toronto.edu/~kriz/cifar-10-python.tar.gz"
        print(f"Downloading CIFAR-10 from {url}...")
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
        with urllib.request.urlopen(req) as resp, open(tgz, "wb") as f_out:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                f_out.write(chunk)
        print("Downloaded CIFAR-10 tar.gz")
    print(f"Extracting {tgz}...")
    with tarfile.open(tgz) as t:
        t.extractall(work)

print("Loading CIFAR-10 batches...")
X = []
for i in range(1, 6):
    with open(os.path.join(d, f"data_batch_{i}"), "rb") as f:
        X.append(pickle.load(f, encoding="bytes")[b"data"])
X = np.concatenate(X).reshape(-1, 3, 32, 32).astype(np.float32) / 255.0

print(f"Loaded {len(X)} training images. Computing reference stats...")
rng = np.random.default_rng(0)
S = X[rng.choice(len(X), 5000, replace=False)]
flat = S.reshape(len(S), -1)
mu = flat.mean(0)
U, sv, Vt = np.linalg.svd(flat - mu, full_matrices=False)
comps = Vt[:2]
proj = (flat[:1000] - mu) @ comps.T

def radial_spectrum(imgs, nb=16):
    g = imgs.mean(1)
    F = np.abs(np.fft.fftshift(np.fft.fft2(g), axes=(-2, -1))) ** 2
    yy, xx = np.mgrid[-16:16, -16:16]
    r = np.sqrt(yy ** 2 + xx ** 2)
    bins = np.minimum((r / (r.max() / nb)).astype(int), nb - 1)
    P = F.mean(0)
    return [float(P[bins == b].mean()) for b in range(nb)]

hist = [
    [float(v) for v in np.histogram(X[:, c], bins=32, range=(0, 1))[0] / X[:, c].size]
    for c in range(3)
]

out = {
    "n_reference": int(len(S)),
    "channel_mean": [float(m) for m in X.mean((0, 2, 3))],
    "channel_std": [float(s) for s in X.std((0, 2, 3))],
    "channel_histogram_32bins": hist,
    "pca": {
        "mean": [round(float(v), 4) for v in mu],
        "components": [[round(float(v), 4) for v in c] for c in comps],
        "explained_variance_ratio": [float(v) for v in (sv[:2] ** 2 / (sv ** 2).sum())],
        "reference_points": [[round(float(a), 4), round(float(b), 4)] for a, b in proj],
    },
    "radial_spectrum_real": radial_spectrum(S[:2000]),
    "note": "pixel-space PCA, radial power spectrum and channel histograms of random CIFAR-10 train images (seed 0)",
}

os.makedirs(out_dir, exist_ok=True)
p = os.path.join(out_dir, "reference_stats.json")
with open(p, "w") as f:
    json.dump(out, f)

print("saved", p, os.path.getsize(p) // 1024, "KB; explained variance", out["pca"]["explained_variance_ratio"])

