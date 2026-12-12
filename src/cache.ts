/**
 * Cache management for the Uiverse galaxy repo.
 * Handles initial clone, pull-to-refresh, and metadata persistence.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { CacheMetadata } from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * Resolve the cache path.
 * Default: ~/.uiverse-mcp/cache — works for npx, global installs, and local dev.
 * Override via UIVERSE_CACHE_PATH env var.
 */
export function getCachePath(): string {
  const envPath = process.env.UIVERSE_CACHE_PATH;
  if (envPath) return envPath;
  return join(homedir(), ".uiverse-mcp", "cache");
}

function getMetadataPath(cachePath: string): string {
  return join(cachePath, ".uiverse-mcp-metadata.json");
}

const GALAXY_URL = "https://github.com/uiverse-io/galaxy.git";

/**
 * Check if the cache is a finished git clone. A clone whose checkout was stopped half way
 * (the server closed while its first start was still cloning) has .git and README.md but
 * never wrote .git/index, and holds only part of the components.
 */
export function cacheExists(cachePath: string): boolean {
  return (
    existsSync(join(cachePath, ".git")) &&
    existsSync(join(cachePath, ".git", "index")) &&
    existsSync(join(cachePath, "README.md"))
  );
}

/** A galaxy clone this server started that never finished its checkout. */
function isUnfinishedGalaxyClone(cachePath: string): boolean {
  const config = join(cachePath, ".git", "config");
  if (!existsSync(config) || existsSync(join(cachePath, ".git", "index"))) return false;
  return readFileSync(config, "utf-8").includes("github.com/uiverse-io/galaxy");
}

/**
 * Ensure the galaxy repo is cloned locally. If missing, clone it; if an earlier clone never
 * finished, replace it. The clone goes into a sibling folder and moves into place only once
 * git has finished, so a start that is stopped half way never leaves a partial cache behind.
 * Returns the cache path.
 */
export async function ensureCache(cachePath: string): Promise<string> {
  if (cacheExists(cachePath)) return cachePath;

  let replace = false;
  if (existsSync(cachePath)) {
    if ((await readdir(cachePath)).length === 0) replace = true;
    else if (isUnfinishedGalaxyClone(cachePath)) replace = true;
    else {
      throw new Error(
        `${cachePath} exists but is not a finished clone of ${GALAXY_URL}. ` +
          `Point UIVERSE_CACHE_PATH at an empty or missing folder.`
      );
    }
  }

  await mkdir(dirname(cachePath), { recursive: true });
  const partial = `${cachePath}.partial-${process.pid}-${Date.now()}`;
  try {
    await execFileAsync("git", ["clone", "--depth=1", GALAXY_URL, partial], {
      timeout: 300_000,
    });
  } catch (err) {
    await rm(partial, { recursive: true, force: true });
    throw err;
  }

  if (replace) {
    const stale = `${cachePath}.stale-${process.pid}-${Date.now()}`;
    await rename(cachePath, stale);
    await rm(stale, { recursive: true, force: true });
  }
  await rename(partial, cachePath);

  return cachePath;
}

/**
 * Pull latest changes from upstream. Returns true if new commits were pulled.
 */
export async function refreshCache(
  cachePath: string
): Promise<{ updated: boolean; new_sha: string; previous_sha: string }> {
  if (!cacheExists(cachePath)) {
    await ensureCache(cachePath);
  }

  const { stdout: prevSha } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: cachePath,
  });
  const previous_sha = prevSha.trim();

  await execFileAsync("git", ["pull", "--ff-only"], {
    cwd: cachePath,
    timeout: 120_000,
  });

  const { stdout: newSha } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: cachePath,
  });
  const new_sha = newSha.trim();

  return {
    updated: previous_sha !== new_sha,
    new_sha,
    previous_sha,
  };
}

/** Read cached metadata (or null if missing / corrupt). */
export async function readMetadata(
  cachePath: string
): Promise<CacheMetadata | null> {
  try {
    const raw = await readFile(getMetadataPath(cachePath), "utf-8");
    return JSON.parse(raw) as CacheMetadata;
  } catch {
    return null;
  }
}

/** Persist metadata after a successful index build. */
export async function writeMetadata(
  cachePath: string,
  meta: CacheMetadata
): Promise<void> {
  await writeFile(getMetadataPath(cachePath), JSON.stringify(meta, null, 2), "utf-8");
}

/** Get the current commit SHA of the cache. */
export async function getCurrentSha(cachePath: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: cachePath,
  });
  return stdout.trim();
}
