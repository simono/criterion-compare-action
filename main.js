import { inspect } from "node:util";
import * as exec from "@actions/exec";
import * as core from "@actions/core";
import * as github from "@actions/github";

const context = github.context;

async function main() {
  const inputs = {
    token: core.getInput("token", { required: true }),
    branchName: core.getInput("branchName", { required: true }),
    cwd: core.getInput("cwd"),
    benchName: core.getInput("benchName"),
    package: core.getInput("package"),
    features: core.getInput("features"),
    defaultFeatures: core.getBooleanInput("defaultFeatures"),
    updateComment: core.getBooleanInput("updateComment"),
  };
  core.debug(`Inputs: ${inspect(inputs)}`);

  const options = {};
  let myOutput = "";
  let myError = "";
  if (inputs.cwd) {
    options.cwd = inputs.cwd;
  }

  let benchCmd = ["bench"];

  if (inputs.package) {
    benchCmd = benchCmd.concat(["--package", inputs.package]);
  }

  if (inputs.benchName) {
    benchCmd = benchCmd.concat(["--bench", inputs.benchName]);
  }

  if (!inputs.defaultFeatures) {
    benchCmd = benchCmd.concat(["--no-default-features"]);
  }

  if (inputs.features) {
    benchCmd = benchCmd.concat(["--features", inputs.features]);
  }

  core.debug("### Install Critcmp ###");
  await exec.exec("cargo", ["install", "critcmp"]);

  core.debug("### Benchmark starting ###");
  await exec.exec(
    "cargo",
    benchCmd.concat(["--", "--save-baseline", "changes"]),
    options,
  );
  core.debug("Changes benchmarked");
  const branchName =
    inputs.branchName || context.payload.pull_request?.base?.ref;
  if (!branchName) {
    throw new Error(
      "No branch name provided and could not determine base branch from pull request context.",
    );
  }
  await exec.exec("git", ["fetch"]);
  await exec.exec("git", ["checkout", branchName]);
  core.debug("Checked out to base branch");
  await exec.exec(
    "cargo",
    benchCmd.concat(["--", "--save-baseline", "base"]),
    options,
  );
  core.debug("Base benchmarked");

  options.listeners = {
    stdout: (data) => {
      myOutput += data.toString();
    },
    stderr: (data) => {
      myError += data.toString();
    },
  };

  await exec.exec("critcmp", ["base", "changes"], options);

  core.setOutput("stdout", myOutput);
  core.setOutput("stderr", myError);

  const resultsAsMarkdown = convertToMarkdown(
    myOutput,
    getCommentHash(inputs),
    context.sha,
  );

  const contextObj = { ...context.issue };

  try {
    await createOrUpdateComment({ inputs, resultsAsMarkdown, contextObj });
  } catch (err) {
    core.warning(`Failed to comment: ${err}`);
    core.info("Commenting is not possible from forks.");

    // If we can't post to the comment, display results here.
    // forkedRepos only have READ ONLY access on GITHUB_TOKEN
    // https://github.community/t5/GitHub-Actions/quot-Resource-not-accessible-by-integration-quot-for-adding-a/td-p/33925
    const resultsAsObject = convertToTableObject(myOutput);
    console.table(resultsAsObject);
  }

  core.debug("Successful run!");
}

async function createOrUpdateComment({
  inputs,
  resultsAsMarkdown,
  contextObj,
}) {
  // An authenticated instance of `@octokit/rest`
  const octokit = github.getOctokit(inputs.token);

  if (inputs.updateComment) {
    // Get all comments on the issue
    const { data: comments } = await octokit.rest.issues.listComments({
      owner: contextObj.owner,
      repo: contextObj.repo,
      issue_number: contextObj.number,
    });
    // Find the comment that was created by this action
    const comment = comments.find((c) =>
      c.body.includes(getCommentHash(inputs)),
    );
    // Update the comment if it exists
    if (comment) {
      await octokit.rest.issues.updateComment({
        owner: contextObj.owner,
        repo: contextObj.repo,
        comment_id: comment.id,
        body: resultsAsMarkdown,
      });
      core.info(
        `Updated comment id '${comment.id}' on issue '${contextObj.number}' in '${contextObj.repo}'.`,
      );
      core.setOutput("comment-id", comment.id);
      return;
    }
  }

  // Create a new comment
  const { data: comment } = await octokit.rest.issues.createComment({
    owner: contextObj.owner,
    repo: contextObj.repo,
    issue_number: contextObj.number,
    body: resultsAsMarkdown,
  });
  core.info(
    `Created comment id '${comment.id}' on issue '${contextObj.number}' in '${contextObj.repo}'.`,
  );
  core.setOutput("comment-id", comment.id);
}

export function getCommentHash(inputs) {
  const parts = [
    inputs.benchName,
    inputs.package,
    inputs.features,
    inputs.defaultFeatures,
  ].join("|");
  return `<!-- criterion-compare-action: ${parts} -->`;
}

export function convertDurToSeconds(dur, units) {
  let seconds;
  switch (units) {
    case "s":
      seconds = dur;
      break;
    case "ms":
      seconds = dur / 1000;
      break;
    case "µs":
      seconds = dur / 1000000;
      break;
    case "ns":
      seconds = dur / 1000000000;
      break;
    default:
      seconds = dur;
      break;
  }

  return seconds;
}

export function isSignificant(changesDur, changesErr, baseDur, baseErr) {
  if (changesDur < baseDur) {
    return changesDur + changesErr < baseDur || baseDur - baseErr > changesDur;
  } else {
    return changesDur - changesErr > baseDur || baseDur + baseErr < changesDur;
  }
}

export function convertToMarkdown(results, commentToken, sha) {
  /* Example results:
    group                            base                                   changes
    -----                            ----                                   -------
    character module                 1.03     22.2±0.41ms        ? B/sec    1.00     21.6±0.53ms        ? B/sec
    directory module – home dir      1.02     21.7±0.69ms        ? B/sec    1.00     21.4±0.44ms        ? B/sec
    full prompt                      1.08     46.0±0.90ms        ? B/sec    1.00     42.7±0.79ms        ? B/sec
  */

  let resultLines = results.trimEnd().split("\n");
  let benchResults = resultLines
    .slice(2) // skip headers
    .map((row) => row.split(/\s{2,}/)) // split if 2+ spaces together
    .map(
      ([
        name,
        baseFactor,
        baseDuration,
        _baseBandwidth,
        changesFactor,
        changesDuration,
        _changesBandwidth,
      ]) => {
        let baseUndefined = typeof baseDuration === "undefined";
        let changesUndefined = typeof changesDuration === "undefined";

        if (!name || (baseUndefined && changesUndefined)) {
          return "";
        }

        let difference = "N/A";
        if (!baseUndefined && !changesUndefined) {
          changesFactor = Number(changesFactor);
          baseFactor = Number(baseFactor);

          let changesDurSplit = changesDuration.split("±");
          let changesUnits = changesDurSplit[1].slice(-2);
          let changesDurSecs = convertDurToSeconds(
            changesDurSplit[0],
            changesUnits,
          );
          let changesErrorSecs = convertDurToSeconds(
            changesDurSplit[1].slice(0, -2),
            changesUnits,
          );

          let baseDurSplit = baseDuration.split("±");
          let baseUnits = baseDurSplit[1].slice(-2);
          let baseDurSecs = convertDurToSeconds(baseDurSplit[0], baseUnits);
          let baseErrorSecs = convertDurToSeconds(
            baseDurSplit[1].slice(0, -2),
            baseUnits,
          );

          difference = -(1 - changesDurSecs / baseDurSecs) * 100;
          difference =
            (changesDurSecs <= baseDurSecs ? "" : "+") +
            difference.toFixed(2) +
            "%";
          if (
            isSignificant(
              changesDurSecs,
              changesErrorSecs,
              baseDurSecs,
              baseErrorSecs,
            )
          ) {
            if (changesDurSecs < baseDurSecs) {
              changesDuration = `**${changesDuration}**`;
            } else if (changesDurSecs > baseDurSecs) {
              baseDuration = `**${baseDuration}**`;
            }

            difference = `**${difference}**`;
          }
        }

        if (baseUndefined) {
          baseDuration = "N/A";
        }

        if (changesUndefined) {
          changesDuration = "N/A";
        }

        name = name.replace(/\|/g, "\\|");

        return `| ${name} | ${baseDuration} | ${changesDuration} | ${difference} |`;
      },
    )
    .join("\n");

  let shortSha = sha.slice(0, 7);
  return [
    `## Benchmark for ${shortSha}`,
    commentToken,
    "<details>",
    "<summary>Click to view benchmark</summary>",
    "",
    "| Test | Base | PR | % |",
    "|------|------|------|---|",
    benchResults,
    "",
    "</details>",
  ].join("\n");
}

export function convertToTableObject(results) {
  /* Example results:
    group                            base                                   changes
    -----                            ----                                   -------
    character module                 1.03     22.2±0.41ms        ? B/sec    1.00     21.6±0.53ms        ? B/sec
    directory module – home dir      1.02     21.7±0.69ms        ? B/sec    1.00     21.4±0.44ms        ? B/sec
    full prompt                      1.08     46.0±0.90ms        ? B/sec    1.00     42.7±0.79ms        ? B/sec
  */

  let resultLines = results.split("\n");
  let benchResults = resultLines
    .slice(2) // skip headers
    .map((row) => row.split(/\s{2,}/)) // split if 2+ spaces together
    .map(
      ([
        name,
        baseFactor,
        baseDuration,
        _baseBandwidth,
        changesFactor,
        changesDuration,
        _changesBandwidth,
      ]) => {
        if (!name || !baseDuration || !changesDuration) {
          return null;
        }

        changesFactor = Number(changesFactor);
        baseFactor = Number(baseFactor);

        let difference = -(1 - changesFactor / baseFactor) * 100;
        difference =
          (changesFactor <= baseFactor ? "" : "+") + difference.toPrecision(2);
        if (changesFactor < baseFactor) {
          changesDuration = `**${changesDuration}**`;
        } else if (changesFactor > baseFactor) {
          baseDuration = `**${baseDuration}**`;
        }

        return {
          name,
          baseDuration,
          changesDuration,
          difference,
        };
      },
    )
    .filter(Boolean);

  return benchResults;
}

// Only run when executed directly, not when imported for testing
if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (e) {
    console.log(e.stack);
    core.setFailed(`Unhandled error:\n${e}`);
  }
}
