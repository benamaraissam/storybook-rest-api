/**
 * Storybook API Server
 *
 * Exposes Storybook stories via REST API
 * Supports Storybook 8, 9, and 10
 */

const express = require("express");
const { createProxyMiddleware } = require("http-proxy-middleware");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const fetch = require("node-fetch");
const chalk = require("chalk");

const {
  extractComponentDocs,
  extractStoryExamples,
  parseStoryFile,
  generateUsageExample,
} = require("./parsers");
const { detectFramework } = require("./utils");

/**
 * Create and configure the Express app
 */
function createApp(config) {
  const app = express();
  const { storybookUrl, projectDir, version } = config;
  const framework = detectFramework(projectDir);

  app.use(express.json());

  // ============================================
  // API Routes
  // ============================================

  // API Documentation
  app.get("/api", (req, res) => {
    res.json({
      success: true,
      name: "Storybook API",
      version: "1.0.0",
      storybookVersion: version || "unknown",
      framework,
      endpoints: {
        "GET /api": "This documentation",
        "GET /api/stories": "Get all stories",
        "GET /api/stories/:storyId": "Get a specific story with details",
        "GET /api/docs/:storyId": "Get full documentation with code examples",
        "GET /api/stories/kind/:kind": "Get stories filtered by kind/category",
      },
      examples: {
        "List stories": "/api/stories",
        "Get story": "/api/stories/example-button--primary",
        "Get docs": "/api/docs/example-button--docs",
      },
    });
  });

  // Get all stories
  app.get("/api/stories", async (req, res) => {
    try {
      const response = await fetch(`${storybookUrl}/index.json`);
      if (!response.ok) {
        return res.status(503).json({
          success: false,
          error: "Storybook is not ready. Please wait...",
          hint: `Make sure Storybook is running at ${storybookUrl}`,
        });
      }

      const data = await response.json();
      const stories = Object.values(data.entries || {}).map((entry) => ({
        id: entry.id,
        name: entry.name,
        title: entry.title,
        kind: entry.kind || entry.title,
        importPath: entry.importPath,
        tags: entry.tags || [],
        type: entry.type,
      }));

      res.json({
        success: true,
        count: stories.length,
        stories,
      });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Get specific story
  app.get("/api/stories/:storyId", async (req, res) => {
    try {
      const { storyId } = req.params;
      const response = await fetch(`${storybookUrl}/index.json`);
      if (!response.ok) {
        return res
          .status(503)
          .json({ success: false, error: "Storybook is not ready" });
      }

      const data = await response.json();
      const entry = data.entries?.[storyId];

      if (!entry) {
        return res
          .status(404)
          .json({ success: false, error: `Story "${storyId}" not found` });
      }

      const story = {
        id: entry.id,
        name: entry.name,
        title: entry.title,
        kind: entry.kind || entry.title,
        importPath: entry.importPath,
        tags: entry.tags || [],
        type: entry.type,
      };

      // Parse story file for additional details
      if (entry.importPath) {
        const cleanPath = entry.importPath.replace(/^\.\//, "");
        const storyFilePath = path.join(projectDir, cleanPath);
        const parsed = parseStoryFile(storyFilePath, storyId, projectDir);
        if (parsed) {
          story.component = parsed.component;
          story.args = parsed.args || {};
          story.argTypes = parsed.argTypes || {};
          if (parsed.componentDocs) {
            story.docs = parsed.componentDocs;
          }
        }
      }

      res.json({ success: true, story });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Get story documentation with code examples
  app.get("/api/docs/:storyId", async (req, res) => {
    try {
      const { storyId } = req.params;
      const response = await fetch(`${storybookUrl}/index.json`);
      if (!response.ok) {
        return res
          .status(503)
          .json({ success: false, error: "Storybook is not ready" });
      }

      const data = await response.json();
      const entry = data.entries?.[storyId];

      if (!entry) {
        return res
          .status(404)
          .json({ success: false, error: `Story "${storyId}" not found` });
      }

      const docs = {
        storyId,
        title: entry.title,
        name: entry.name,
        type: entry.type,
        framework,
      };

      if (entry.importPath && !entry.importPath.endsWith(".mdx")) {
        const cleanPath = entry.importPath.replace(/^\.\//, "");
        const storyFilePath = path.join(projectDir, cleanPath);

        if (fs.existsSync(storyFilePath)) {
          const content = fs.readFileSync(storyFilePath, "utf8");

          // Get component info
          const componentMatch = content.match(/component:\s*(\w+)/);
          if (componentMatch) {
            docs.component = componentMatch[1];

            const importMatch = content.match(
              new RegExp(
                `import\\s*\\{[^}]*${componentMatch[1]}[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`,
              ),
            );
            if (importMatch) {
              const storyDir = path.dirname(storyFilePath);
              let componentFilePath = path.resolve(storyDir, importMatch[1]);

              // Try different extensions
              const extensions = [
                "",
                ".ts",
                ".tsx",
                ".js",
                ".jsx",
                ".vue",
                ".svelte",
              ];
              for (const ext of extensions) {
                const fullPath = componentFilePath + ext;
                if (fs.existsSync(fullPath)) {
                  const componentDocs = extractComponentDocs(fullPath);
                  if (componentDocs) {
                    docs.selector = componentDocs.selector;
                    docs.template = componentDocs.template;
                    docs.componentCode = componentDocs.componentCode;
                    docs.properties = componentDocs.properties;
                    docs.componentDescription = componentDocs.description;
                  }
                  break;
                }
              }
            }
          }

          // Get story examples
          const storyExamples = extractStoryExamples(storyFilePath);
          if (storyExamples) {
            docs.imports = storyExamples.imports;
            docs.metaCode = storyExamples.meta;
            docs.storyExamples = storyExamples.stories;

            if (docs.selector && storyExamples.stories) {
              docs.usageExamples = {};
              Object.entries(storyExamples.stories).forEach(([name, story]) => {
                docs.usageExamples[name] = generateUsageExample(
                  docs.selector,
                  story.args,
                  name,
                  framework,
                );
              });
            }
          }
        }
      } else if (entry.importPath && entry.importPath.endsWith(".mdx")) {
        // MDX documentation file
        const cleanPath = entry.importPath.replace(/^\.\//, "");
        const mdxPath = path.join(projectDir, cleanPath);
        if (fs.existsSync(mdxPath)) {
          docs.mdxContent = fs.readFileSync(mdxPath, "utf8");
        }
      }

      res.json({ success: true, docs });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Get stories by kind/category
  app.get("/api/stories/kind/:kind", async (req, res) => {
    try {
      const { kind } = req.params;
      const response = await fetch(`${storybookUrl}/index.json`);
      if (!response.ok) {
        return res
          .status(503)
          .json({ success: false, error: "Storybook is not ready" });
      }

      const data = await response.json();
      const stories = Object.values(data.entries || {})
        .filter((entry) => entry.kind === kind || entry.title === kind)
        .map((entry) => ({
          id: entry.id,
          name: entry.name,
          title: entry.title,
          kind: entry.kind || entry.title,
          type: entry.type,
        }));

      res.json({ success: true, count: stories.length, kind, stories });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Health check endpoint
  app.get("/api/health", async (req, res) => {
    try {
      // Check if Storybook is reachable
      const storybookResponse = await fetch(`${storybookUrl}/index.json`, {
        timeout: 5000,
      });
      const storybookReady = storybookResponse.ok;

      // Get dependency status
      const dependencies = {
        storybook: storybookReady ? "healthy" : "unhealthy",
        api: "healthy",
      };

      // Return appropriate status code
      if (storybookReady) {
        res.status(200).json({
          status: "healthy",
          timestamp: new Date().toISOString(),
          version: config.version,
          dependencies: dependencies,
        });
      } else {
        res.status(503).json({
          status: "unhealthy",
          timestamp: new Date().toISOString(),
          version: config.version,
          dependencies: dependencies,
          error: "Storybook is not reachable",
        });
      }
    } catch (error) {
      res.status(503).json({
        status: "unhealthy",
        timestamp: new Date().toISOString(),
        version: config.version,
        dependencies: {
          storybook: "unhealthy",
          api: "healthy",
        },
        error: error.message || "Unknown error checking Storybook health",
      });
    }
  });

  return app;
}

/**
 * Start Storybook process
 */
function startStorybookProcess(config) {
  const { storybookPort, projectDir, version, framework } = config;

  console.log(chalk.blue("→") + ` Starting Storybook (internal)...`);

  let cmd = "npx";
  let args = ["storybook", "dev", "-p", storybookPort.toString(), "--no-open"];

  // For Angular projects with Storybook 8+, try Angular builder first, fallback to standard CLI
  if (framework === "angular" && version >= 8) {
    const angularJsonPath = path.join(projectDir, "angular.json");
    if (fs.existsSync(angularJsonPath)) {
      try {
        const angularJson = JSON.parse(
          fs.readFileSync(angularJsonPath, "utf8"),
        );
        // Find the project with storybook target
        for (const [projectName, project] of Object.entries(
          angularJson.projects || {},
        )) {
          if (project.architect?.storybook) {
            // Ensure compodoc is disabled to avoid -e option conflicts
            if (
              !angularJson.projects[projectName].architect.storybook.options
            ) {
              angularJson.projects[projectName].architect.storybook.options =
                {};
            }
            angularJson.projects[
              projectName
            ].architect.storybook.options.compodoc = false;
            angularJson.projects[projectName].architect.storybook.options.port =
              storybookPort;
            fs.writeFileSync(
              angularJsonPath,
              JSON.stringify(angularJson, null, 2),
            );

            // Try using npm script if it exists
            const packageJsonPath = path.join(projectDir, "package.json");
            if (fs.existsSync(packageJsonPath)) {
              const packageJson = JSON.parse(
                fs.readFileSync(packageJsonPath, "utf8"),
              );
              if (
                packageJson.scripts?.storybook &&
                packageJson.scripts.storybook.includes("ng run")
              ) {
                // Use npm script
                cmd = "npm";
                args = ["run", "storybook"];
                console.log(
                  chalk.dim(`   Using npm script for Angular builder`),
                );
                break;
              }
            }
            // Use npm run instead of direct ng command to avoid npx issues
            cmd = "npm";
            args = ["run", "storybook"];
            console.log(chalk.dim(`   Using Angular builder via npm script`));
            break;
          }
        }
      } catch (error) {
        console.log(
          chalk.yellow(
            "⚠️  Could not read angular.json, falling back to standard Storybook CLI",
          ),
        );
      }
    } else {
      console.log(
        chalk.yellow(
          "⚠️  No angular.json found. Using standard Storybook CLI...",
        ),
      );
    }
  }

  const storybook = spawn(cmd, args, {
    cwd: projectDir,
    shell: true, // Use shell: true for npm scripts
    stdio: "pipe",
    env: {
      ...process.env,
      // Ensure Storybook uses the correct port
      PORT: storybookPort.toString(),
      STORYBOOK_PORT: storybookPort.toString(),
    },
  });

  // Show all Storybook logs
  storybook.stdout.on("data", (data) => {
    const msg = data.toString();
    // Show all Storybook output
    process.stdout.write(chalk.dim("[Storybook] ") + msg);
  });

  storybook.stderr.on("data", (data) => {
    const msg = data.toString();
    // Filter out noisy warnings but show everything else
    if (!msg.includes("ExperimentalWarning") && !msg.includes("punycode")) {
      // Show all stderr output (errors, warnings, etc.)
      process.stderr.write(chalk.dim("[Storybook] ") + msg);

      // Provide helpful messages for specific errors
      if (
        msg.includes("not supported") ||
        msg.includes("deprecated") ||
        msg.includes("AngularLegacyBuildOptionsError")
      ) {
        console.log(
          chalk.yellow(
            "\n⚠️  Angular projects with Storybook 8+ require Angular builder configuration.",
          ),
        );
        console.log(
          chalk.dim(
            "   Make sure your angular.json has a storybook target configured.",
          ),
        );
        console.log(
          chalk.dim(
            "   You may need to run: npx storybook@latest automigrate\n",
          ),
        );
      }

      if (msg.includes("unknown option") && framework === "angular") {
        console.log(chalk.yellow("\n⚠️  Angular CLI error detected."));
        console.log(
          chalk.dim(
            "   Try running Storybook manually first: npm run storybook",
          ),
        );
        console.log(
          chalk.dim(
            "   Or use: npx storybook dev -p 6010 (if your setup supports it)\n",
          ),
        );
      }
    }
  });

  storybook.on("close", (code) => {
    if (code !== 0) {
      console.log(chalk.yellow(`[Storybook] Process exited with code ${code}`));
    }
  });

  return storybook;
}

/**
 * Start the server
 */
async function startServer(config) {
  const { port, storybookPort, storybookUrl, projectDir, proxy } = config;

  const app = createApp(config);
  let storybookProcess = null;

  if (proxy) {
    // Start Storybook
    storybookProcess = startStorybookProcess(config);

    // Add proxy middleware for all non-API requests
    app.use(
      "/",
      createProxyMiddleware({
        target: storybookUrl,
        changeOrigin: true,
        ws: true,
        onError: (err, req, res) => {
          if (res.writeHead) {
            res.writeHead(503, { "Content-Type": "text/html" });
            res.end(`
            <html>
              <head><title>Storybook Starting...</title></head>
              <body style="font-family: sans-serif; padding: 40px; text-align: center;">
                <h1>⏳ Storybook is starting...</h1>
                <p>Please wait a moment and refresh this page.</p>
                <script>setTimeout(() => location.reload(), 3000);</script>
              </body>
            </html>
          `);
          }
        },
      }),
    );
  }

  // Start the server
  return new Promise((resolve) => {
    const server = app.listen(port, async () => {
      console.log("");
      console.log(
        chalk.blue(
          "═══════════════════════════════════════════════════════════",
        ),
      );
      console.log(
        chalk.blue("  ⏳ API server started, waiting for Storybook..."),
      );
      console.log(
        chalk.blue(
          "═══════════════════════════════════════════════════════════",
        ),
      );
      console.log("");

      // Wait for Storybook to be ready
      if (proxy && storybookProcess) {
        let storybookReady = false;
        const maxWaitTime = 120000; // 2 minutes
        const startTime = Date.now();
        const checkInterval = 2000; // Check every 2 seconds

        while (!storybookReady && Date.now() - startTime < maxWaitTime) {
          try {
            const response = await fetch(`${storybookUrl}/index.json`);
            if (response.ok) {
              const data = await response.json();
              if (data.entries && Object.keys(data.entries).length > 0) {
                storybookReady = true;
                break;
              }
            }
          } catch (error) {
            // Storybook not ready yet, continue waiting
          }
          await new Promise((resolve) => setTimeout(resolve, checkInterval));
        }

        if (storybookReady) {
          console.log("");
          console.log(
            chalk.green(
              "═══════════════════════════════════════════════════════════",
            ),
          );
          console.log(chalk.green("  ✓ Storybook is ready!"));
          console.log(
            chalk.green(
              "═══════════════════════════════════════════════════════════",
            ),
          );
          console.log("");
          console.log(
            `  ${chalk.bold("URL:")}          ${chalk.cyan(`http://localhost:${port}`)}`,
          );
          console.log(
            `  ${chalk.bold("API:")}          ${chalk.cyan(`http://localhost:${port}/api`)}`,
          );
          console.log(
            `  ${chalk.bold("Stories:")}      ${chalk.cyan(`http://localhost:${port}/api/stories`)}`,
          );
          console.log("");
          console.log(chalk.dim("  Press Ctrl+C to stop"));
          console.log("");
        } else {
          console.log("");
          console.log(
            chalk.yellow(
              "═══════════════════════════════════════════════════════════",
            ),
          );
          console.log(
            chalk.yellow(
              "  ⚠️  Storybook is taking longer than expected to start",
            ),
          );
          console.log(
            chalk.yellow(
              "═══════════════════════════════════════════════════════════",
            ),
          );
          console.log("");
          console.log(
            `  ${chalk.bold("URL:")}          ${chalk.cyan(`http://localhost:${port}`)}`,
          );
          console.log(
            `  ${chalk.bold("API:")}          ${chalk.cyan(`http://localhost:${port}/api`)}`,
          );
          console.log(
            `  ${chalk.bold("Stories:")}      ${chalk.cyan(`http://localhost:${port}/api/stories`)}`,
          );
          console.log("");
          console.log(
            chalk.dim(
              "  The API server is running, but Storybook may still be starting.",
            ),
          );
          console.log(
            chalk.dim("  Check the Storybook logs above for any errors."),
          );
          console.log(chalk.dim("  Press Ctrl+C to stop"));
          console.log("");
        }
      } else {
        // No proxy mode - just show server info
        console.log("");
        console.log(
          chalk.green(
            "═══════════════════════════════════════════════════════════",
          ),
        );
        console.log(chalk.green("  ✓ Server started successfully!"));
        console.log(
          chalk.green(
            "═══════════════════════════════════════════════════════════",
          ),
        );
        console.log("");
        console.log(
          `  ${chalk.bold("URL:")}          ${chalk.cyan(`http://localhost:${port}`)}`,
        );
        console.log(
          `  ${chalk.bold("API:")}          ${chalk.cyan(`http://localhost:${port}/api`)}`,
        );
        console.log(
          `  ${chalk.bold("Stories:")}      ${chalk.cyan(`http://localhost:${port}/api/stories`)}`,
        );
        console.log("");
        console.log(chalk.dim("  Press Ctrl+C to stop"));
        console.log("");
      }

      resolve(server);
    });

    // Handle shutdown
    const shutdown = () => {
      console.log(chalk.yellow("\n  Shutting down..."));
      if (storybookProcess) {
        storybookProcess.kill();
      }
      server.close(() => {
        process.exit(0);
      });
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

module.exports = {
  createApp,
  startServer,
  startStorybookProcess,
};
