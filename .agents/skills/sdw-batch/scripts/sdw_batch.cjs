#!/usr/bin/env node
'use strict';

// sdw-batch CLI: loop a specification list through sdw-run single runs.

const fs = require('fs');
const path = require('path');
const queue = require('./batch_queue.cjs');
const sdwRunner = require('../../sdw-run/scripts/sdw_runner.cjs');

// Spec 00411 AC3/AC4: with enableMultiAgent true, run sdw_runner pre-flight
// before any manifest mutation or delegation; skipped entirely otherwise.
function multiAgentPreflightForBatch(root, options = {}) {
  const targetRoot = root ? path.resolve(root) : process.cwd();
  let config = {};
  const configFile = path.join(targetRoot, '.sdw', 'config.json');
  if (fs.existsSync(configFile)) {
    // Spec 00572: a malformed file fails closed (main reports exit 1)
    // instead of silently degrading to an empty config.
    try {
      config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (e) {
      throw new Error(`invalid .sdw/config.json: ${e.message}`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('invalid .sdw/config.json: expected a JSON object');
    }
  }
  if (config.enableMultiAgent !== true) return { ok: true, skipped: true, failures: [] };
  return sdwRunner.runPreflight({ config, root: targetRoot, env: (options && options.env) || process.env });
}

const USAGE = `Usage: node sdw_batch.cjs <subcommand> [specPath...] [options]

Subcommands:
  run <specPath...>       Execute each specification as an independent sdw-run single run
  resume [batchId]        Continue a paused batch from its first non-completed item
  status [batchId]        Show batch progress
  help                    Show this help

Options:
  --root <path>           Target workspace project root
  --batch-id <id>         Explicit batch identifier
  --continue-on-error     Continue the queue when a specification fails
  --auto-merge            Await pull-request merge between specs (default: automation.autoMerge)
  --no-auto-merge         Advance on run completion even with an open pull request
  --turbo                 Force every item onto the sdw-run turbo short path (overrides turboBatch config)
  --loop                  Poll the configured SCM provider for open issues between items, import and enqueue them (default: false)
  --no-sync               Skip sdw-spec sync after a completed specification
  --dry-run               Validate the specification list and print the plan only
  --json                  Print the raw manifest file unchanged as JSON
  -h, --help              Show this help`;

function parseArgs(argv) {
  const options = {
    subcommand: null,
    specPaths: [],
    batchId: null,
    root: null,
    json: false,
    dryRun: false,
    turbo: false,
    loop: false
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--continue-on-error') options.continueOnError = true;
    else if (arg === '--auto-merge') options.autoMerge = true;
    else if (arg === '--no-auto-merge') options.autoMerge = false;
    else if (arg === '--no-sync') options.noSync = true;
    else if (arg === '--turbo') options.turbo = true;
    else if (arg === '--loop') options.loop = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--root') options.root = argv[++i];
    else if (arg.startsWith('--root=')) options.root = arg.slice(7);
    else if (arg === '--batch-id') options.batchId = argv[++i];
    else if (arg.startsWith('--batch-id=')) options.batchId = arg.slice(11);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`);
    else positional.push(arg);
  }
  options.subcommand = positional[0] || null;
  if (options.subcommand === 'run') {
    options.specPaths = positional.slice(1);
  } else if (options.subcommand === 'resume' || options.subcommand === 'status') {
    options.batchId = options.batchId || positional[1] || null;
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    console.error(USAGE);
    return 1;
  }

  if (!options.subcommand || options.help || options.subcommand === 'help') {
    console.log(USAGE);
    return options.help || options.subcommand === 'help' ? 0 : 1;
  }

  try {
    if ((options.subcommand === 'run' || options.subcommand === 'resume') && !options.dryRun) {
      const preflight = multiAgentPreflightForBatch(options.root, options);
      if (!preflight.ok) {
        for (const failure of preflight.failures || []) {
          console.error(`Error: multi-agent pre-flight failed: ${sdwRunner.formatPreflightFailure(failure)}`);
        }
        return 1;
      }
    }
    switch (options.subcommand) {
      case 'run':
        return queue.runBatch(options.specPaths, options);
      case 'resume':
        return queue.resumeBatch(options.batchId, options);
      case 'status': {
        const config = queue.loadConfig(options.root);
        if (options.json) {
          const raw = queue.loadManifestRaw(config, options.batchId);
          if (raw === null) {
            if (options.batchId) {
              console.error(`Error: No batch manifest found for batch "${options.batchId}".`);
              return 1;
            }
            console.log('No batch running');
            console.log('Start one with: sdw-batch run <specPath...>');
            return 0;
          }
          JSON.parse(raw);
          console.log(raw.endsWith('\n') ? raw.slice(0, -1) : raw);
          return 0;
        }
        const manifest = queue.loadManifest(config, options.batchId);
        if (!manifest) {
          if (options.batchId) {
            console.error(`Error: No batch manifest found for batch "${options.batchId}".`);
            return 1;
          }
          console.log('No batch running');
          console.log('Start one with: sdw-batch run <specPath...>');
          return 0;
        }
        console.log(queue.formatStatus(manifest, { config }));
        return 0;
      }
      default:
        console.error(`Unknown subcommand: "${options.subcommand}". Run with --help.`);
        return 1;
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 1;
  }
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { main, parseArgs, USAGE, multiAgentPreflightForBatch };
