import fs from 'node:fs/promises';
import path from 'node:path';
import { fromPackageRoot, fromRepoRoot, log } from '../src/utils';

const BUILD_DIR = fromRepoRoot('docs/build');
const MANIFEST_PATH = path.join(BUILD_DIR, 'llms-manifest.json');
const DOCS_DEST = fromPackageRoot('.docs');

// Top-level categories that should keep their index.md files
const TOP_LEVEL_CATEGORIES = ['docs', 'guides', 'models', 'reference'];

interface ManifestEntry {
  path: string;
  title: string;
  category: string;
  folderPath: string;
}

interface Manifest {
  version: string;
  generatedAt: string;
  packages: Record<string, ManifestEntry[]>;
}

async function loadManifest(): Promise<Manifest> {
  const content = await fs.readFile(MANIFEST_PATH, 'utf-8');
  return JSON.parse(content) as Manifest;
}

/**
 * Converts a source path like "docs/agents/adding-voice/llms.txt" to the destination path.
 *
 * Rules:
 * - Top-level category index files stay as index.md (e.g., docs/llms.txt -> docs/index.md)
 * - Other files become folder-name.md (e.g., docs/agents/adding-voice/llms.txt -> docs/agents/adding-voice.md)
 */
function getDestinationPath(relativePath: string): string {
  // Remove llms.txt from the path to get the folder path
  const folderPath = path.dirname(relativePath);
  const parts = folderPath.split(path.sep);

  // If this is a top-level category (e.g., "docs" or "reference"), keep as index.md
  if (parts.length === 1 && TOP_LEVEL_CATEGORIES.includes(parts[0]!)) {
    return path.join(folderPath, 'index.md');
  }

  // Otherwise, convert folder/index.md to folder.md
  // e.g., docs/agents/adding-voice -> docs/agents/adding-voice.md
  const parentDir = path.dirname(folderPath);
  const folderName = path.basename(folderPath);
  return path.join(parentDir, `${folderName}.md`);
}

async function copyLlmsTxtFiles() {
  log('Loading manifest and copying documentation files...');

  // Clean up existing .docs directory
  try {
    await fs.rm(DOCS_DEST, { recursive: true });
    log('Cleaned up existing .docs directory');
  } catch {
    // Ignore if directory doesn't exist
  }

  // Create destination directory
  await fs.mkdir(DOCS_DEST, { recursive: true });

  // Load manifest
  const manifest = await loadManifest();

  // Collect unique entries (since same entry can appear in multiple packages)
  const uniqueEntries = new Map<string, ManifestEntry>();
  for (const entries of Object.values(manifest.packages)) {
    for (const entry of entries) {
      uniqueEntries.set(entry.path, entry);
    }
  }

  let copiedCount = 0;
  const errors: string[] = [];

  // Copy all unique files from the manifest
  for (const entry of uniqueEntries.values()) {
    const sourcePath = path.join(BUILD_DIR, entry.path);
    const destRelativePath = getDestinationPath(entry.path);
    const destPath = path.join(DOCS_DEST, destRelativePath);

    try {
      // Create destination directory
      await fs.mkdir(path.dirname(destPath), { recursive: true });

      // Copy the llms.txt file as .md
      await fs.copyFile(sourcePath, destPath);
      copiedCount++;
    } catch (error) {
      const errorMsg = `Failed to copy ${entry.path}: ${error instanceof Error ? error.message : String(error)}`;
      errors.push(errorMsg);
      log(`⚠️ ${errorMsg}`);
    }
  }

  log(`✅ Copied ${copiedCount} documentation files as .md`);
  if (errors.length > 0) {
    log(`⚠️ ${errors.length} files failed to copy`);
  }
}

export async function prepare() {
  log('Preparing documentation...');
  await copyLlmsTxtFiles();
  log('Documentation preparation complete!');
}

try {
  await prepare();
} catch (error) {
  console.error('Error preparing documentation:', error);
  process.exit(1);
}
