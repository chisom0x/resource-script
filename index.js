require("dotenv").config();
const express = require("express");
const { Pool } = require("pg");
const axios = require("axios");
const cheerio = require("cheerio");

const app = express();
app.use(express.json({ limit: "10mb" }));

// === CONFIG ===
const SERPER_API_KEY =  "c5037c16987681091d94af5dff52ebccda018466";


const PG_CONN = {
  user: process.env.PGUSER,
  host: process.env.PGHOST,
  database: process.env.PGDATABASE,
  password: process.env.PGPASSWORD,
  port: parseInt(process.env.PGPORT, 10) || 5432,
};

const pool = new Pool(PG_CONN);

// Platform popularity weights
const PLATFORM_WEIGHTS = {
  "medium.com": 70,
  "youtube.com": 100,
};
const DEFAULT_WEIGHT = 30;

// === UTILS ===
function getPlatformWeight(url) {
  try {
    const domain = new URL(url).hostname.replace("www.", "");
    for (const [platform, weight] of Object.entries(PLATFORM_WEIGHTS)) {
      if (domain.includes(platform)) return weight;
    }
  } catch (e) {
    console.warn("Invalid URL for weighting:", url);
  }
  return DEFAULT_WEIGHT;
}

function countTagMatches(title, tags) {
  if (!title) return 0;
  const lowerTitle = title.toLowerCase();
  return tags.filter((tag) => lowerTitle.includes(tag.toLowerCase())).length;
}

async function extractImage(url) {
  try {
    const { data: html } = await axios.get(url, { timeout: 5000 });
    const $ = cheerio.load(html);

    let img = $('meta[property="og:image"]').attr("content");
    if (img) return img;

    img = $('meta[name="twitter:image"]').attr("content");
    if (img) return img;

    img =
      $('link[rel="icon"]').attr("href") ||
      $('link[rel="shortcut icon"]').attr("href");
    if (img) {
      try {
        return new URL(img, url).href;
      } catch {
        return null;
      }
    }

    return null;
  } catch (e) {
    console.warn(`Failed to extract image from ${url}:`, e.message);
    return null;
  }
}

// === MAIN BACKGROUND TASK ===
async function processSearchItem(item, index) {
  const { title, searchcue, level, bucket, role, skills, tags } = item;

  console.log(`\n[Item ${index}] Starting: "${searchcue}"`);
  console.log(`[Item ${index}] Tags: [${tags.join(", ")}]`);

  // 1. Call Serper API
  const serperUrl = "https://google.serper.dev/search";
  const serperData = {
    q: searchcue,
    num: 10,
  };

  let results;
  try {
    const response = await axios.post(serperUrl, serperData, {
      headers: {
        "X-API-KEY": SERPER_API_KEY,
        "Content-Type": "application/json",
      },
    });
    results = response.data.organic || [];
    console.log(`[Item ${index}] Got ${results.length} results from Serper API`);
  } catch (e) {
    console.error(`[Item ${index}] Serper API failed:`, e.message);
    return;
  }

  if (results.length === 0) {
    console.log(`[Item ${index}] No results — skipping`);
    return;
  }

  // 2. Rank results
  const ranked = results.map((res, i) => {
    const url = res.link;
    const pageTitle = res.title || "";
    const tagMatches = countTagMatches(pageTitle, tags);
    const platformScore = getPlatformWeight(url);
    const totalScore = tagMatches * 10 + platformScore;

    console.log(
      `[Item ${index}] Result ${
        i + 1
      }: score=${totalScore} (tags=${tagMatches}, platform=${platformScore}) — ${url}`
    );
    return { ...res, totalScore, tagMatches, platformScore };
  });

  ranked.sort((a, b) => b.totalScore - a.totalScore);
  const best = ranked[0];
  console.log(
    `[Item ${index}] Selected top result: ${best.link} (score: ${best.totalScore})`
  );

  // 3. Extract image
  console.log(`[Item ${index}] Extracting image from ${best.link}...`);
  const imageUrl = await extractImage(best.link);
  if (imageUrl) {
    console.log(`[Item ${index}] Image found: ${imageUrl}`);
  } else {
    console.log(`[Item ${index}] No image found — using null`);
  }

  // 4. Insert into DB
  const client = await pool.connect();
  try {
    await client.query(
      `INSERT INTO internal_tool_data (title, level, bucket, role, url, skills, image)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [title, level, bucket, role, best.link, skills, imageUrl]
    );
    console.log(`[Item ${index}] INSERTED into DB`);
  } catch (e) {
    console.error(`[Item ${index}] DB INSERT FAILED:`, e.message);
  } finally {
    client.release();
  }
}

// === EXPRESS ENDPOINT ===
app.post("/trigger", async (req, res) => {
  const items = req.body;

  if (!Array.isArray(items)) {
    return res.status(400).json({ error: "Body must be an array" });
  }

  // Fire-and-forget background task
  (async () => {
    console.log(`\nStarting background job with ${items.length} items...\n`);
    for (let i = 0; i < items.length; i++) {
      await processSearchItem(items[i], i + 1);
    }
    console.log(`\nBackground job completed.\n`);
  })();

  res.status(202).json({ message: "Job started", item_count: items.length });
});

// === UPDATE FORMATS ENDPOINT (without ID) ===
app.patch("/update-formats", async (req, res) => {
  const client = await pool.connect();
  try {
    // Fetch all rows with just the URL
    const { rows } = await client.query(
      `SELECT url FROM internal_tool_data`
    );

    console.log(`Found ${rows.length} records to process for format detection.`);

    for (const row of rows) {
      const url = row.url;
      if (!url) continue;

      let format = "ARTICLE"; // default

      try {
        const hostname = new URL(url).hostname.toLowerCase();
        if (hostname.includes("youtube.com")) {
          format = "VIDEO";
        } else if (
          hostname.includes("udemy.com") ||
          hostname.includes("coursera.org")
        ) {
          format = "COURSE";
        }
      } catch (e) {
        console.warn(`Skipping invalid URL: ${url}`);
        continue;
      }

      // Update using URL as the identifier
      await client.query(
        `UPDATE internal_tool_data SET format = $1 WHERE url = $2`,
        [format, url]
      );
    }

    res.status(200).json({
      message: "Format update completed",
      processed: rows.length,
    });
  } catch (error) {
    console.error("Failed to update formats:", error.message);
    res.status(500).json({ error: "Internal server error" });
  } finally {
    client.release();
  }
});

// === START SERVER ===
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\nExpress server listening on port ${PORT}`);
  console.log(`POST to /trigger with your array\n`);
});


// PGUSER=postgres
// PGHOST=localhost
// PGDATABASE=resource
// PGPASSWORD=kelvin
// PGPORT=5432