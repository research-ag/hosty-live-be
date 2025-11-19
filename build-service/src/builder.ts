import "dotenv/config";
import { promises as fs } from "fs";
import { join } from "path";
import { exec } from "child_process";
import { promisify } from "util";
import fetch from "node-fetch";
import yauzl from "yauzl";
import { createClient } from "@supabase/supabase-js";
import { deployToInternetComputer } from "./utils/ic-deployment";

const execAsync = promisify(exec);

export interface BuildRequest {
  deploymentId: string;
  sourceZipUrl: string;
  buildCommand: string;
  outputDir: string;
  jobId: string;
  dryRun?: boolean;
}

export interface GitBuildRequest {
  deploymentId: string;
  gitRepoUrl: string;
  buildCommand: string;
  outputDir: string;
  branch: string;
  jobId: string;
  dryRun?: boolean;
}

export interface BuildResult {
  success: boolean;
  builtAssetsUrl?: string;
  buildLogs?: string;
  error?: string;
  duration?: number;
}

export async function processDeployment(request: BuildRequest): Promise<void> {
  const { deploymentId, sourceZipUrl, buildCommand, outputDir, jobId, dryRun } =
    request;
  const startTime = Date.now();
  let buildLogs = "";

  // For local development, use project root; for production, use /tmp
  const isLocal = process.env.NODE_ENV !== "production";

  console.log(
    `[ZIP-BUILD] Starting build process for deployment ${deploymentId}`
  );
  console.log(`[ZIP-BUILD] Request:`, JSON.stringify(request, null, 2));

  try {
    // Create temporary directories
    const tempDir = isLocal
      ? join(process.cwd(), "temp", `build_${jobId}`)
      : `/tmp/build_${jobId}`;
    const sourceDir = join(tempDir, "source");
    const buildDir = join(tempDir, "build");

    await fs.mkdir(tempDir, { recursive: true });
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(buildDir, { recursive: true });

    buildLogs += `Created temporary directories\n`;

    // Download source zip
    buildLogs += `Downloading source from ${sourceZipUrl}\n`;
    const zipResponse = await fetch(sourceZipUrl);
    if (!zipResponse.ok) {
      throw new Error(`Failed to download source: ${zipResponse.status}`);
    }

    const zipBuffer = await zipResponse.buffer();
    const zipPath = join(tempDir, "source.zip");
    await fs.writeFile(zipPath, zipBuffer);

    buildLogs += `Downloaded ${zipBuffer.length} bytes\n`;

    // Extract zip file
    buildLogs += `Extracting source files\n`;
    await extractZip(zipPath, sourceDir);

    // Check if project is in a subdirectory (common when zipping a folder)
    let actualSourceDir = sourceDir;
    const packageJsonPath = join(sourceDir, "package.json");

    try {
      await fs.access(packageJsonPath);
      buildLogs += `Found package.json at root level\n`;
    } catch {
      // package.json not at root, check subdirectories
      buildLogs += `package.json not found at root, checking subdirectories\n`;
      try {
        const entries = await fs.readdir(sourceDir, { withFileTypes: true });
        const dirs = entries.filter(
          (entry) =>
            entry.isDirectory() &&
            !entry.name.startsWith(".") &&
            entry.name !== "__MACOSX"
        );

        for (const dir of dirs) {
          const subDirPath = join(sourceDir, dir.name);
          const subPackageJsonPath = join(subDirPath, "package.json");
          try {
            await fs.access(subPackageJsonPath);
            actualSourceDir = subDirPath;
            buildLogs += `Found package.json in subdirectory: ${dir.name}\n`;
            break;
          } catch {
            // Continue checking other directories
          }
        }
      } catch (readError) {
        buildLogs += `Failed to read source directory: ${readError}\n`;
      }
    }

    // Find package.json and determine package manager
    const actualPackageJsonPath = join(actualSourceDir, "package.json");
    let packageManager = "npm";

    try {
      await fs.access(actualPackageJsonPath);

      // Check for lock files to determine package manager
      try {
        await fs.access(join(actualSourceDir, "yarn.lock"));
        packageManager = "yarn";
      } catch {
        try {
          await fs.access(join(actualSourceDir, "pnpm-lock.yaml"));
          packageManager = "pnpm";
        } catch {
          packageManager = "npm";
        }
      }

      buildLogs += `Detected package manager: ${packageManager}\n`;
    } catch {
      buildLogs += `No package.json found, skipping dependency installation\n`;
    }

    const normalizedOutputDir = (outputDir && outputDir.length > 0) ? outputDir : ".";
    const shouldBuild = typeof buildCommand === "string" && buildCommand.trim().length > 0;

    if (shouldBuild) {
      // Install dependencies
      if (await fileExists(actualPackageJsonPath)) {
        buildLogs += `Installing dependencies with ${packageManager}\n`;

        // Use proper CI/non-interactive flags for each package manager
        const installCommand =
          packageManager === "yarn"
            ? "yarn install --frozen-lockfile --non-interactive"
            : packageManager === "pnpm"
              ? "pnpm install --frozen-lockfile --reporter=summary"
              : "npm ci";

        const { stdout: installStdout, stderr: installStderr } = await execAsync(
          installCommand,
          {
            cwd: actualSourceDir,
            timeout: 300000, // 5 minutes timeout
            maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large outputs
            env: {
              ...process.env,
              // Force non-interactive mode and disable progress bars
              NODE_ENV: "development", // Ensure devDependencies are installed
              YARN_SILENT: "false",
              NPM_CONFIG_PROGRESS: "false",
              NPM_CONFIG_SPIN: "false",
            },
          }
        );

        // Only log essential install info, not verbose output
        if (installStdout.trim()) {
          const summarizedOutput =
            installStdout.length > 500
              ? installStdout.substring(0, 500) +
              `... (${installStdout.length} chars total)`
              : installStdout;
          buildLogs += `Install summary: ${summarizedOutput}\n`;
        }
        if (installStderr) buildLogs += `Install warnings: ${installStderr}\n`;

        // Verify installation succeeded by checking if node_modules exists
        const nodeModulesPath = join(actualSourceDir, "node_modules");
        try {
          await fs.access(nodeModulesPath);
          buildLogs += `Dependencies installed successfully - node_modules found\n`;
        } catch {
          buildLogs += `Warning: node_modules directory not found after installation\n`;
        }
      }

      // Run build command
      buildLogs += `Running build command: ${buildCommand}\n`;
      const { stdout: buildStdout, stderr: buildStderr } = await execAsync(
        buildCommand,
        {
          cwd: actualSourceDir,
          timeout: 600000, // 10 minutes timeout
          maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large outputs
        }
      );

      buildLogs += `Build stdout: ${buildStdout}\n`;
      if (buildStderr) buildLogs += `Build stderr: ${buildStderr}\n`;
    }

    if (!shouldBuild) {
      buildLogs += `No build command provided, skipping dependency installation and build step\n`;
    }

    // Determine output path
    const outputPath = normalizedOutputDir === "." ? actualSourceDir : join(actualSourceDir, normalizedOutputDir);

    // Check if output directory exists when not using root
    if (normalizedOutputDir !== ".") {
      try {
        await fs.access(outputPath);
        buildLogs += `Output directory found: ${outputPath}\n`;
      } catch {
        // List available directories to help debug
        buildLogs += `Output directory '${outputDir}' not found after build\n`;
        try {
          const files = await fs.readdir(actualSourceDir, {
            withFileTypes: true,
          });
          const dirs = files.filter((f) => f.isDirectory()).map((f) => f.name);
          buildLogs += `Available directories in source: ${dirs.join(", ")}\n`;

          // Check for common output directory names
          const commonOutputDirs = [
            "dist",
            "build",
            "out",
            "public",
            ".next",
            "_site",
          ];
          const foundOutputDirs = dirs.filter((dir) =>
            commonOutputDirs.includes(dir)
          );
          if (foundOutputDirs.length > 0) {
            buildLogs += `Possible output directories found: ${foundOutputDirs.join(
              ", "
            )}\n`;
          }
        } catch (listError) {
          buildLogs += `Failed to list source directories: ${listError}\n`;
        }
        throw new Error(
          `Output directory '${outputDir}' not found after build. Check build logs for available directories.`
        );
      }
    }

    // Verify index.html exists at the root of the output directory
    const hasIndex = await hasIndexHtml(outputPath);
    if (!hasIndex) {
      throw new Error("index.html not found at the root of the build output directory");
    }

    const duration = Date.now() - startTime;
    buildLogs += `Build completed in ${duration}ms\n`;

    // If dryRun, skip deployment to IC
    if (dryRun) {
      buildLogs += `Dry run enabled: skipping deployment to IC. Verified index.html exists.\n`;
      console.log(`[ZIP-BUILD][DRY-RUN] Build verified for ${deploymentId} at ${outputPath}`);
    } else {
      // Deploy to IC directly from local files (no need for Supabase Storage!)
      await deployToInternetComputer(
        deploymentId,
        outputPath,
        buildLogs,
        duration
      );
    }

    // Cleanup (skip in local development for debugging)
    if (!isLocal) {
      await fs.rm(tempDir, { recursive: true, force: true });
    } else {
      buildLogs += `Temp files preserved for debugging at: ${tempDir}\n`;
    }
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    const userFriendlyError = getUserFriendlyError(
      error instanceof Error ? error : errorMessage
    );

    buildLogs += `Build failed: ${errorMessage}\n`;

    // Add temp directory info for debugging
    const tempDir = isLocal
      ? join(process.cwd(), "temp", `build_${jobId}`)
      : `/tmp/build_${jobId}`;
    if (isLocal) {
      buildLogs += `Temp files preserved for debugging at: ${tempDir}\n`;
    }

    console.error(
      `[ZIP-BUILD] Build failed for deployment ${deploymentId}:`,
      error
    );
    console.error(
      `[ZIP-BUILD] Error stack:`,
      error instanceof Error ? error.stack : "No stack"
    );

    // Update database directly instead of using webhook (skip on dry run)
    if (!dryRun) {
      try {
        await updateDeploymentStatusDirect(
          deploymentId,
          "FAILED",
          userFriendlyError,
          {
            build_logs: buildLogs,
            duration_ms: duration,
          }
        );
      } catch (updateError) {
        console.error(
          `[ZIP-BUILD] Failed to update deployment status:`,
          updateError
        );
      }
    }
  }
}

export async function processGitDeployment(
  request: GitBuildRequest
): Promise<void> {
  const { deploymentId, gitRepoUrl, buildCommand, outputDir, branch, jobId, dryRun } =
    request;
  const startTime = Date.now();
  let buildLogs = "";

  const isLocal = process.env.NODE_ENV !== "production";

  console.log(
    `[GIT-BUILD] Starting git build process for deployment ${deploymentId}`
  );
  console.log(`[GIT-BUILD] Request:`, JSON.stringify(request, null, 2));

  try {
    const tempDir = isLocal
      ? join(process.cwd(), "temp", `build_${jobId}`)
      : `/tmp/build_${jobId}`;
    const sourceDir = join(tempDir, "source");
    const buildDir = join(tempDir, "build");

    await fs.mkdir(tempDir, { recursive: true });
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(buildDir, { recursive: true });

    buildLogs += `Created temporary directories: ${tempDir}\n`;
    buildLogs += `Cloning git repository: ${gitRepoUrl}\n`;
    buildLogs += `Branch: ${branch}\n`;

    if (!dryRun) {
      await updateDeploymentStatusDirect(
        deploymentId,
        "BUILDING",
        "Cloning repository"
      );
    }

    const cloneCommand = `git clone --depth 1 --branch ${branch} ${gitRepoUrl} ${sourceDir}`;
    const { stdout: cloneStdout, stderr: cloneStderr } = await execAsync(
      cloneCommand
    );

    buildLogs += `Clone stdout: ${cloneStdout}\n`;
    if (cloneStderr) {
      buildLogs += `Clone stderr: ${cloneStderr}\n`;
    }

    buildLogs += `Repository cloned successfully\n`;

    const actualSourceDir = sourceDir;
    const sourceFiles = await fs.readdir(actualSourceDir);
    buildLogs += `Source files found: ${sourceFiles.join(", ")}\n`;

    let packageManager = "npm";
    if (await fileExists(join(actualSourceDir, "yarn.lock"))) {
      packageManager = "yarn";
    } else if (await fileExists(join(actualSourceDir, "pnpm-lock.yaml"))) {
      packageManager = "pnpm";
    }

    buildLogs += `Detected package manager: ${packageManager}\n`;

    const installCommand =
      packageManager === "yarn"
        ? "yarn install"
        : packageManager === "pnpm"
          ? "pnpm install"
          : "npm install";

    buildLogs += `Running install command: ${installCommand}\n`;
    if (!dryRun) {
      await updateDeploymentStatusDirect(
        deploymentId,
        "BUILDING",
        "Installing dependencies"
      );
    }

    const { stdout: installStdout, stderr: installStderr } = await execAsync(
      installCommand,
      {
        cwd: actualSourceDir,
        timeout: 5 * 60 * 1000,
      }
    );

    buildLogs += `Install stdout: ${installStdout}\n`;
    if (installStderr) {
      buildLogs += `Install stderr: ${installStderr}\n`;
    }

    buildLogs += `Running build command: ${buildCommand}\n`;
    if (!dryRun) {
      await updateDeploymentStatusDirect(
        deploymentId,
        "BUILDING",
        "Building project"
      );
    }

    const { stdout: buildStdout, stderr: buildStderr } = await execAsync(
      buildCommand,
      {
        cwd: actualSourceDir,
        timeout: 10 * 60 * 1000,
      }
    );

    buildLogs += `Build stdout: ${buildStdout}\n`;
    if (buildStderr) {
      buildLogs += `Build stderr: ${buildStderr}\n`;
    }

    const outputPath = outputDir && outputDir.length > 0 ? join(actualSourceDir, outputDir) : actualSourceDir;
    if (outputDir && outputDir !== ".") {
      try {
        await fs.access(outputPath);
        buildLogs += `Output directory found: ${outputPath}\n`;
      } catch {
        buildLogs += `Output directory '${outputDir}' not found after build\n`;
        try {
          const files = await fs.readdir(actualSourceDir, {
            withFileTypes: true,
          });
          const dirs = files.filter((f) => f.isDirectory()).map((f) => f.name);
          buildLogs += `Available directories in source: ${dirs.join(", ")}\n`;

          const commonOutputDirs = [
            "dist",
            "build",
            "out",
            "public",
            ".next",
            "_site",
          ];
          const foundOutputDirs = dirs.filter((dir) =>
            commonOutputDirs.includes(dir)
          );
          if (foundOutputDirs.length > 0) {
            buildLogs += `Possible output directories found: ${foundOutputDirs.join(
              ", "
            )}\n`;
          }
        } catch (listError) {
          buildLogs += `Failed to list source directories: ${listError}\n`;
        }
        throw new Error(
          `Output directory '${outputDir}' not found after build. Check build logs for available directories.`
        );
      }
    }

    // Verify index.html exists
    const hasIndex = await hasIndexHtml(outputPath);
    if (!hasIndex) {
      throw new Error("index.html not found in the build output directory");
    }

    const duration = Date.now() - startTime;
    buildLogs += `Build completed in ${duration}ms\n`;

    if (dryRun) {
      buildLogs += `Dry run enabled: skipping deployment to IC. Verified index.html exists.\n`;
      console.log(`[GIT-BUILD][DRY-RUN] Build verified for ${deploymentId} at ${outputPath}`);
    } else {
      await deployToInternetComputer(
        deploymentId,
        outputPath,
        buildLogs,
        duration
      );
    }

    if (!isLocal) {
      await fs.rm(tempDir, { recursive: true, force: true });
    } else {
      buildLogs += `Temporary directory preserved for debugging: ${tempDir}\n`;
    }

    console.log(
      `[GIT-BUILD] Git build process completed for deployment ${deploymentId}`
    );
  } catch (error) {
    console.error(
      `[GIT-BUILD] Git build process error for deployment ${deploymentId}:`,
      error
    );
    console.error(
      `[GIT-BUILD] Error stack:`,
      error instanceof Error ? error.stack : "No stack"
    );
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error occurred";
    const userFriendlyError = getUserFriendlyError(
      error instanceof Error ? error : errorMessage
    );

    buildLogs += `Build failed: ${errorMessage}\n`;

    if (!dryRun) {
      try {
        await updateDeploymentStatusDirect(
          deploymentId,
          "FAILED",
          userFriendlyError,
          {
            build_logs: buildLogs,
            duration_ms: Date.now() - startTime,
          }
        );
      } catch (updateError) {
        console.error(
          `[GIT-BUILD] Failed to update deployment status:`,
          updateError
        );
      }
    }
  }
}

async function extractZip(zipPath: string, extractDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err: any, zipfile: any) => {
      if (err) return reject(err);
      if (!zipfile) return reject(new Error("Failed to open zip file"));

      zipfile.readEntry();
      zipfile.on("entry", (entry: any) => {
        if (/\/$/.test(entry.fileName)) {
          // Directory entry
          zipfile.readEntry();
        } else {
          // File entry
          zipfile.openReadStream(entry, (err: any, readStream: any) => {
            if (err) return reject(err);
            if (!readStream)
              return reject(new Error("Failed to open read stream"));

            const filePath = join(extractDir, entry.fileName);
            fs.mkdir(join(filePath, ".."), { recursive: true })
              .then(() => {
                const writeStream = require("fs").createWriteStream(filePath);
                readStream.pipe(writeStream);
                writeStream.on("close", () => zipfile.readEntry());
                writeStream.on("error", reject);
              })
              .catch(reject);
          });
        }
      });

      zipfile.on("end", resolve);
      zipfile.on("error", reject);
    });
  });
}

// Removed sendWebhook function - no longer needed since we handle everything directly

async function hasIndexHtml(dir: string): Promise<boolean> {
  try {
    const indexPath = join(dir, "index.html");
    await fs.access(indexPath);
    return true;
  } catch {
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

function getUserFriendlyError(error: Error | string): string {
  const errorMessage = typeof error === "string" ? error : error.message;
  const errorLower = errorMessage.toLowerCase();

  // Git-related errors
  if (
    errorLower.includes("remote branch") &&
    errorLower.includes("not found")
  ) {
    return "Repository branch not found";
  }
  if (
    errorLower.includes("repository not found") ||
    errorLower.includes("not found in upstream")
  ) {
    return "Repository not found";
  }
  if (
    errorLower.includes("permission denied") ||
    errorLower.includes("authentication failed")
  ) {
    return "Repository access denied";
  }
  if (errorLower.includes("git clone") || errorLower.includes("cloning into")) {
    return "Failed to clone repository";
  }

  // Build-related errors
  if (
    errorLower.includes("command not found") ||
    errorLower.includes("is not recognized")
  ) {
    return "Build command not found";
  }
  if (
    errorLower.includes("permission denied") &&
    errorLower.includes("eacces")
  ) {
    return "Permission denied during build";
  }
  if (errorLower.includes("enospc") || errorLower.includes("no space left")) {
    return "Insufficient disk space";
  }
  if (errorLower.includes("timeout") || errorLower.includes("timed out")) {
    return "Build timeout exceeded";
  }
  if (
    errorLower.includes("module not found") ||
    errorLower.includes("cannot resolve module")
  ) {
    return "Missing dependencies";
  }
  if (
    errorLower.includes("syntax error") ||
    errorLower.includes("unexpected token")
  ) {
    return "Code syntax error";
  }
  if (errorLower.includes("out of memory") || errorLower.includes("killed")) {
    return "Build ran out of memory";
  }

  // Package manager errors
  if (errorLower.includes("npm err") || errorLower.includes("yarn error")) {
    return "Package installation failed";
  }
  if (errorLower.includes("lockfile") || errorLower.includes("lock file")) {
    return "Dependency lock file issue";
  }

  // File system errors
  if (
    errorLower.includes("output directory") &&
    errorLower.includes("not found")
  ) {
    return "Build output directory not found";
  }
  if (
    errorLower.includes("failed to download") ||
    errorLower.includes("download source")
  ) {
    return "Failed to download source code";
  }
  if (errorLower.includes("failed to extract") || errorLower.includes("zip")) {
    return "Failed to extract source files";
  }

  // Internet Computer deployment errors
  if (
    errorLower.includes("error while making call") ||
    errorLower.includes("fetch failed")
  ) {
    return "Deployment to Internet Computer failed";
  }
  if (errorLower.includes("cycles") || errorLower.includes("wallet")) {
    return "Insufficient cycles for deployment";
  }
  if (errorLower.includes("canister") && errorLower.includes("not found")) {
    return "Target canister not found";
  }

  // Generic fallbacks
  if (errorLower.includes("failed") || errorLower.includes("error")) {
    return "Build process failed";
  }

  return "Unknown error occurred";
}

// Removed uploadToSupabaseStorage - no longer needed since we deploy directly from local files

async function updateDeploymentStatusDirect(
  deploymentId: string,
  status: string,
  statusReason?: string,
  additionalFields?: any
): Promise<void> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    console.error("Supabase configuration missing for direct database update");
    return;
  }

  // For local development, use external URL instead of internal Docker URL
  const externalSupabaseUrl = supabaseUrl.includes("kong:8000")
    ? "http://127.0.0.1:54321"
    : supabaseUrl;

  try {
    const supabase = createClient(externalSupabaseUrl, supabaseServiceKey);

    const updateData: any = {
      status,
      status_reason: statusReason,
      updated_at: new Date().toISOString(),
      ...additionalFields,
    };

    const { error } = await supabase
      .from("deployments")
      .update(updateData)
      .eq("id", deploymentId);

    if (error) {
      console.error(
        `[DB-UPDATE] Failed to update deployment ${deploymentId} status directly:`,
        error
      );
    } else {
      console.log(
        `[DB-UPDATE] Updated deployment ${deploymentId} status to ${status} directly`
      );
    }
  } catch (error) {
    console.error(
      `[DB-UPDATE] Error in direct database update for deployment ${deploymentId}:`,
      error
    );
    console.error(
      `[DB-UPDATE] Error stack:`,
      error instanceof Error ? error.stack : "No stack"
    );
  }
}
