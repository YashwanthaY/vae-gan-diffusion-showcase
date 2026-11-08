import puppeteer from 'puppeteer-core';
import fs from 'fs';
import path from 'path';

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function run() {
  const outDir = path.join('screenshots', 'graphs');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: edgePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });

  try {
    const page = await browser.newPage();
    
    // Listen to console errors
    page.on('console', msg => {
      if (msg.type() === 'error') {
        console.error('[Browser Error]', msg.text());
      }
    });

    console.log('Navigating to http://localhost:3000 ...');
    await page.setViewport({ width: 1920, height: 1080 });
    await page.goto('http://localhost:3000', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise(r => setTimeout(r, 2000));

    // Scroll to live lab
    const labEl = await page.$('#live-lab');
    if (!labEl) {
      throw new Error('#live-lab not found');
    }
    await page.evaluate(el => el.scrollIntoView({ behavior: 'instant', block: 'start' }), labEl);
    await new Promise(r => setTimeout(r, 1000));

    // Press 'KeyG' or click Graphs button
    console.log('Switching to Graphs view...');
    const graphsBtn = await page.$('button[data-view="graphs"]');
    if (graphsBtn) {
      await graphsBtn.click();
    } else {
      await page.keyboard.press('KeyG');
    }
    await new Promise(r => setTimeout(r, 2000));

    // Check for "reference_stats.json missing"
    const missingWarning = await page.evaluate(() => {
      return document.body.innerText.includes('reference_stats.json missing');
    });
    console.log('Is "reference_stats.json missing" present?:', missingWarning);

    // Check canvas count
    const canvasCount = await page.evaluate(() => {
      const liveLab = document.querySelector('#live-lab');
      return liveLab ? liveLab.querySelectorAll('canvas').length : 0;
    });
    console.log('Live Lab canvas count:', canvasCount);

    // Extract takeaways
    const takeaways = await page.evaluate(() => {
      const texts = [];
      const els = document.querySelectorAll('#live-lab [data-takeaway]');
      els.forEach(el => texts.push(el.innerText));
      return texts;
    });
    console.log('Takeaway texts detected:', takeaways);

    // Save desktop screenshot
    const desktopPath = path.join(outDir, 'graphs_view_desktop.png');
    await page.screenshot({ path: desktopPath });
    console.log('Saved', desktopPath);

    // Switch to mobile viewport
    await page.setViewport({ width: 390, height: 844 });
    await new Promise(r => setTimeout(r, 1000));
    const mobilePath = path.join(outDir, 'graphs_view_mobile.png');
    await page.screenshot({ path: mobilePath });
    console.log('Saved', mobilePath);

  } catch (err) {
    console.error('Error during verification:', err);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

run();

