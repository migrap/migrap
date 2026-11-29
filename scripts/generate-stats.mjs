#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const ASSETS_DIR = resolve(ROOT, "assets");
const CACHE_PATH = resolve(ASSETS_DIR, "stats-cache.json");

const USERNAME = process.env.GITHUB_USERNAME || "migrap";
const TOKEN = process.env.STATS_TOKEN || process.env.GITHUB_TOKEN;

if (!TOKEN) {
  console.error("Missing STATS_TOKEN or GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const EXCLUDED_LANGUAGES = new Set([
  "HTML",
  "CSS",
  "SCSS",
  "Sass",
  "Less",
  "Shell",
  "Dockerfile",
  "Makefile",
  "Blade",
  "Antlers",
  "Nix",
  "HCL",
  "Batchfile",
  "PowerShell",
  "Procfile",
  "GDScript",
]);

const FALLBACK_COLORS = {
  Elixir: "#6e4a7e",
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  PHP: "#4F5D95",
  Python: "#3572A5",
  Go: "#00ADD8",
  Rust: "#dea584",
  Other: "#8b949e",
};

async function graphql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": `${USERNAME}-profile-stats`,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${await res.text()}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  return json.data;
}

async function fetchContributions() {
  const data = await graphql(
    `
      query ($login: String!) {
        user(login: $login) {
          contributionsCollection {
            restrictedContributionsCount
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  contributionCount
                  date
                }
              }
            }
          }
        }
      }
    `,
    { login: USERNAME }
  );

  const cal = data.user.contributionsCollection.contributionCalendar;
  const weeks = cal.weeks;
  const days = weeks.flatMap((w) => w.contributionDays);

  let longestStreak = 0;
  let running = 0;
  for (const day of days) {
    if (day.contributionCount > 0) {
      running++;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  let currentStreak = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].contributionCount > 0) {
      currentStreak++;
    } else if (i === days.length - 1) {
      // Allow today to have 0 commits so far without breaking streak
      continue;
    } else {
      break;
    }
  }

  const activeDays = days.filter((d) => d.contributionCount > 0).length;
  const totalContributions = cal.totalContributions;
  let completedWeeks = weeks;
  const lastWeek = weeks[weeks.length - 1];
  if (
    lastWeek &&
    lastWeek.contributionDays.length === 1 &&
    lastWeek.contributionDays[0].contributionCount === 0
  ) {
    completedWeeks = weeks.slice(0, -1);
  }
  const weeklyTotals = completedWeeks
    .slice(-26)
    .map((w) => w.contributionDays.reduce((sum, d) => sum + d.contributionCount, 0));

  return {
    totalContributions,
    activeDays,
    totalDays: days.length,
    activePct: Math.round((activeDays / Math.max(days.length, 1)) * 100),
    longestStreak,
    currentStreak,
    weeklyAvg: Math.round(totalContributions / Math.max(completedWeeks.length, 1)),
    weeklyTotals,
    hasPrivateContributions:
      data.user.contributionsCollection.restrictedContributionsCount > 0,
  };
}

async function fetchRecentLanguages() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 365);
  const cutoffIso = cutoff.toISOString();

  const data = await graphql(`
    query {
      viewer {
        repositories(
          first: 100
          ownerAffiliations: [OWNER, ORGANIZATION_MEMBER]
          isFork: false
          orderBy: { field: PUSHED_AT, direction: DESC }
        ) {
          nodes {
            isPrivate
            pushedAt
            languages(first: 8, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node {
                  name
                  color
                }
              }
            }
          }
        }
      }
    }
  `);

  const nodes = data.viewer?.repositories?.nodes || [];
  const hasPrivateRepos = nodes.some((n) => n.isPrivate);
  if (!hasPrivateRepos) {
    // Running with a token that cannot read private repos; let caller reuse cache
    return null;
  }

  const byLang = new Map();
  for (const repo of nodes) {
    if (!repo.pushedAt || repo.pushedAt < cutoffIso) continue;
    for (const edge of repo.languages?.edges || []) {
      const name = edge.node.name;
      if (EXCLUDED_LANGUAGES.has(name)) continue;
      const existing = byLang.get(name) || {
        name,
        color: edge.node.color || FALLBACK_COLORS[name] || "#8b949e",
        bytes: 0,
      };
      existing.bytes += edge.size;
      byLang.set(name, existing);
    }
  }

  const sorted = [...byLang.values()].sort((a, b) => b.bytes - a.bytes);
  const totalBytes = sorted.reduce((sum, l) => sum + l.bytes, 0);
  if (totalBytes === 0) return null;

  const top = sorted.slice(0, 5);
  const topBytes = top.reduce((sum, l) => sum + l.bytes, 0);

  return top.map((l) => ({
    name: l.name,
    color: l.color,
    pct: +((l.bytes / topBytes) * 100).toFixed(1),
  }));
}

async function loadCache() {
  try {
    return JSON.parse(await readFile(CACHE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatNumber(n) {
  return new Intl.NumberFormat("en-US").format(n);
}

function renderSvg(stats, theme) {
  const palette =
    theme === "dark"
      ? {
          bg: "#0d1117",
          surface: "#161b22",
          border: "#30363d",
          divider: "#21262d",
          text: "#e6edf3",
          muted: "#8b949e",
          accent: "#a371f7",
          barFill: "#8957e5",
          barFillHi: "#a371f7",
          barBg: "#21262d",
        }
      : {
          bg: "#ffffff",
          surface: "#f6f8fa",
          border: "#d0d7de",
          divider: "#e5e9ef",
          text: "#1f2328",
          muted: "#656d76",
          accent: "#8250df",
          barFill: "#8250df",
          barFillHi: "#6e40c9",
          barBg: "#eaeef2",
        };

  const width = 800;
  const height = 294;
  const font =
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

  // 26-week velocity bar chart geometry (right column)
  const chartX = 430;
  const chartY = 92;
  const chartW = 344;
  const chartH = 76;
  const weeks = stats.weeklyTotals;
  const maxWeek = Math.max(...weeks, 1);
  const gap = 3.5;
  const barW = (chartW - gap * (weeks.length - 1)) / weeks.length;

  const barsSvg = weeks
    .map((val, idx) => {
      const ratio = val / maxWeek;
      const h = val === 0 ? 3 : Math.max(6, Math.round(ratio * chartH));
      const x = +(chartX + idx * (barW + gap)).toFixed(2);
      const y = chartY + chartH - h;
      const isRecent = idx >= weeks.length - 4;
      const fill = val === 0 ? palette.barBg : isRecent ? palette.barFillHi : palette.barFill;
      const opacity = val === 0 ? 1 : +(0.45 + ratio * 0.55).toFixed(2);
      return `<rect x="${x}" y="${y}" width="${barW.toFixed(2)}" height="${h}" rx="2.5" fill="${fill}" fill-opacity="${opacity}" />`;
    })
    .join("\n      ");

  // Stacked language bar geometry
  const langBarX = 26;
  const langBarY = 230;
  const langBarW = 748;
  const langBarH = 10;

  let cursorX = langBarX;
  const langSegs = stats.languages.map((lang, idx) => {
    const isLast = idx === stats.languages.length - 1;
    const segW = isLast
      ? Math.max(0, langBarX + langBarW - cursorX)
      : +((lang.pct / 100) * langBarW).toFixed(2);
    const seg = `<rect x="${cursorX.toFixed(2)}" y="${langBarY}" width="${segW.toFixed(2)}" height="${langBarH}" fill="${escapeXml(lang.color)}" />`;
    cursorX += segW;
    return seg;
  });

  // Language legend spaced cleanly across 5 items
  const legendStep = langBarW / Math.max(stats.languages.length, 1);
  const legendSvg = stats.languages
    .map((lang, idx) => {
      const lx = Math.round(langBarX + idx * legendStep);
      const ly = 262;
      return `
      <g transform="translate(${lx}, ${ly})">
        <circle cx="5" cy="-4" r="4.5" fill="${escapeXml(lang.color)}" />
        <text x="16" y="0" font-size="12.5" font-weight="600" fill="${palette.text}">${escapeXml(lang.name)}</text>
        <text x="16" y="16" font-size="11.5" fill="${palette.muted}">${lang.pct.toFixed(1)}%</text>
      </g>`;
    })
    .join("");

  const kpis = [
    {
      x: 26,
      y: 74,
      value: formatNumber(stats.totalContributions),
      label: "Contributions",
      sub: "Last 12 months",
    },
    {
      x: 218,
      y: 74,
      value: `${stats.activeDays} days`,
      label: "Active Days",
      sub: `${stats.activePct}% of the year`,
    },
    {
      x: 26,
      y: 140,
      value: `${stats.longestStreak} days`,
      label: "Longest Streak",
      sub: `${stats.currentStreak}d current`,
    },
    {
      x: 218,
      y: 140,
      value: `${formatNumber(stats.weeklyAvg)} / wk`,
      label: "Weekly Pace",
      sub: "52-week average",
    },
  ];

  const kpisSvg = kpis
    .map(
      (k) => `
      <g transform="translate(${k.x}, ${k.y})">
        <text x="0" y="0" font-size="11.5" font-weight="500" fill="${palette.muted}">${escapeXml(k.label)}</text>
        <text x="0" y="25" font-size="22" font-weight="700" fill="${palette.text}" letter-spacing="-0.3">${escapeXml(k.value)}</text>
        <text x="0" y="42" font-size="11" fill="${palette.muted}">${escapeXml(k.sub)}</text>
      </g>`
    )
    .join("");

  const updated = stats.updatedAt.slice(0, 10);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Michael Park Engineering Activity and Stack">
  <defs>
    <clipPath id="lang-bar-clip">
      <rect x="${langBarX}" y="${langBarY}" width="${langBarW}" height="${langBarH}" rx="5" />
    </clipPath>
  </defs>
  <style>
    text { font-family: ${font}; }
  </style>

  <!-- Card Container -->
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="${palette.bg}" stroke="${palette.border}" />

  <!-- Header -->
  <circle cx="32" cy="28" r="5" fill="${palette.accent}" />
  <text x="46" y="33" font-size="14.5" font-weight="600" fill="${palette.text}">Engineering Activity</text>
  <text x="${width - 26}" y="32" text-anchor="end" font-size="11.5" fill="${palette.muted}">Rolling 12 months · Public + Private · Updated ${escapeXml(updated)}</text>
  <line x1="26" y1="48" x2="${width - 26}" y2="48" stroke="${palette.divider}" />

  <!-- Left: KPI Grid -->
  ${kpisSvg}

  <!-- Vertical Separator -->
  <line x1="404" y1="64" x2="404" y2="184" stroke="${palette.divider}" />

  <!-- Right: 26-Week Velocity Sparkline -->
  <text x="${chartX}" y="74" font-size="11.5" font-weight="500" fill="${palette.muted}">Weekly Activity (Last 26 Weeks)</text>
  <text x="${chartX + chartW}" y="74" text-anchor="end" font-size="11" fill="${palette.muted}">Peak ${formatNumber(maxWeek)} / wk</text>
  <g>
      ${barsSvg}
  </g>
  <text x="${chartX}" y="184" font-size="10.5" fill="${palette.muted}">26 weeks ago</text>
  <text x="${chartX + chartW}" y="184" text-anchor="end" font-size="10.5" fill="${palette.muted}">This week</text>

  <!-- Bottom Divider -->
  <line x1="26" y1="202" x2="${width - 26}" y2="202" stroke="${palette.divider}" />

  <!-- Language Breakdown -->
  <text x="26" y="221" font-size="11.5" font-weight="500" fill="${palette.muted}">Top Languages (Active Repositories · Last 12 Months)</text>
  <g clip-path="url(#lang-bar-clip)">
    ${langSegs.join("\n    ")}
  </g>
  ${legendSvg}
</svg>
`;
}

async function main() {
  await mkdir(ASSETS_DIR, { recursive: true });
  const cache = await loadCache();

  const contributions = await fetchContributions();

  let languages = null;
  try {
    languages = await fetchRecentLanguages();
  } catch (err) {
    console.warn(`Skipping private repo language fetch (${err.message}); using cache if available.`);
  }

  if (!languages) {
    languages = cache?.languages || [
      { name: "TypeScript", color: "#3178c6", pct: 49.0 },
      { name: "PHP", color: "#4F5D95", pct: 26.9 },
      { name: "Elixir", color: "#6e4a7e", pct: 14.1 },
      { name: "JavaScript", color: "#f1e05a", pct: 7.0 },
      { name: "Python", color: "#3572A5", pct: 3.0 },
    ];
  }

  const stats = {
    ...contributions,
    languages,
    updatedAt: new Date().toISOString().slice(0, 10),
  };

  await writeFile(CACHE_PATH, JSON.stringify(stats, null, 2) + "\n", "utf8");
  await writeFile(resolve(ASSETS_DIR, "stats-dark.svg"), renderSvg(stats, "dark"), "utf8");
  await writeFile(resolve(ASSETS_DIR, "stats-light.svg"), renderSvg(stats, "light"), "utf8");

  console.log(
    `Generated stats SVGs: ${stats.totalContributions} contributions, ${stats.activeDays} active days, ${stats.languages.length} languages.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
