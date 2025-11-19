import "dotenv/config";
import express from "express";
import cors from "cors";
import { processDeployment, processGitDeployment } from "./builder";
import { executeDnsQueries } from "./dns-query";

const app = express();
const port = process.env.PORT || 8080;

// Middleware
app.use(cors());
app.use(express.json({ limit: "10mb" }));

// Health check endpoint
app.get("/health", (req, res) => {
  res.json({ status: "healthy", timestamp: new Date().toISOString() });
});

// Build endpoint
app.post("/build", async (req, res) => {
  try {
    const { deploymentId, sourceZipUrl, buildCommand, outputDir, dryRun } = req.body;

    // Validate required fields
    if (!deploymentId || !sourceZipUrl) {
      return res.status(400).json({
        success: false,
        error: "Missing required fields: deploymentId, sourceZipUrl",
      });
    }

    // Normalize optional fields
    const normalizedBuildCommand =
      typeof buildCommand === "string" ? buildCommand : "";
    const normalizedOutputDir =
      typeof outputDir === "string" && outputDir.length > 0 ? outputDir : ".";

    // Validate authorization
    const authHeader = req.headers.authorization;
    const expectedToken = process.env.BUILD_SERVICE_TOKEN || "default-token";

    console.log("=== authHeader", authHeader?.slice(7));
    console.log("=== expectedToken", expectedToken);

    if (
      !authHeader ||
      !authHeader.startsWith("Bearer ") ||
      authHeader.slice(7) !== expectedToken
    ) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    // Generate job ID
    const jobId = `build_${deploymentId}_${Date.now()}`;

    // Start build process asynchronously
    processDeployment({
      deploymentId,
      sourceZipUrl,
      buildCommand: normalizedBuildCommand,
      outputDir: normalizedOutputDir,
      jobId,
      dryRun: !!dryRun,
    }).catch((error) => {
      console.error(
        `[SERVER] Build process error for deployment ${deploymentId}:`,
        error
      );
      console.error(
        `[SERVER] Error stack:`,
        error instanceof Error ? error.stack : "No stack"
      );
    });

    // Return immediately with job ID
    res.json({
      success: true,
      jobId,
      message: "Build started",
    });
  } catch (error) {
    console.error("Build endpoint error:", error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Internal server error",
    });
  }
});

// Git build endpoint
app.post("/build-git", async (req, res) => {
  try {
    const { deploymentId, gitRepoUrl, buildCommand, outputDir, branch, dryRun } =
      req.body;

    if (!deploymentId || !gitRepoUrl) {
      return res.status(400).json({
        success: false,
        error: "Missing required fields: deploymentId, gitRepoUrl",
      });
    }

    const normalizedBuildCommand =
      typeof buildCommand === "string" ? buildCommand : "";
    const normalizedOutputDir =
      typeof outputDir === "string" && outputDir.length > 0 ? outputDir : ".";

    const authHeader = req.headers.authorization;
    const expectedToken = process.env.BUILD_SERVICE_TOKEN || "default-token";

    if (
      !authHeader ||
      !authHeader.startsWith("Bearer ") ||
      authHeader.slice(7) !== expectedToken
    ) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const jobId = `build_git_${deploymentId}_${Date.now()}`;

    processGitDeployment({
      deploymentId,
      gitRepoUrl,
      buildCommand: normalizedBuildCommand,
      outputDir: normalizedOutputDir,
      branch: branch || "main",
      jobId,
      dryRun: !!dryRun,
    }).catch((error) => {
      console.error(
        `[SERVER] Git build process error for deployment ${deploymentId}:`,
        error
      );
      console.error(
        `[SERVER] Error stack:`,
        error instanceof Error ? error.stack : "No stack"
      );
    });

    res.json({
      success: true,
      jobId,
      message: "Git build started",
    });
  } catch (error) {
    console.error("Git build endpoint error:", error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Internal server error",
    });
  }
});

// DNS query endpoint
app.post("/dns-query", async (req, res) => {
  try {
    const { queries } = req.body;

    // Validate required fields
    if (!queries || !Array.isArray(queries)) {
      return res.status(400).json({
        error: "Missing required field: queries (array)",
      });
    }

    // Validate authorization
    const authHeader = req.headers.authorization;
    const expectedToken = process.env.BUILD_SERVICE_TOKEN || "default-token";

    if (
      !authHeader ||
      !authHeader.startsWith("Bearer ") ||
      authHeader.slice(7) !== expectedToken
    ) {
      return res.status(401).json({
        error: "Unauthorized",
      });
    }

    // Execute DNS queries
    const results = await executeDnsQueries(queries);

    res.json({ results });
  } catch (error) {
    console.error("DNS query endpoint error:", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Internal server error",
    });
  }
});

// Error handling middleware
app.use(
  (
    error: Error,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    console.error("Unhandled error:", error);
    res.status(500).json({
      success: false,
      error: "Internal server error",
    });
  }
);

// Start server
app.listen(port, () => {
  console.log(`Build service listening on port ${port}`);
  console.log(`Health check: http://localhost:${port}/health`);
});
