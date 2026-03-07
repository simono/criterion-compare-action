import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  convertDurToSeconds,
  isSignificant,
  getCommentHash,
  convertToMarkdown,
  convertToTableObject,
} from "./main.js";

describe("convertDurToSeconds", () => {
  it("passes through seconds", () => {
    assert.equal(convertDurToSeconds(1.5, "s"), 1.5);
  });

  it("converts milliseconds", () => {
    assert.equal(convertDurToSeconds(500, "ms"), 0.5);
  });

  it("converts microseconds", () => {
    assert.equal(convertDurToSeconds(1000000, "µs"), 1);
  });

  it("converts nanoseconds", () => {
    assert.equal(convertDurToSeconds(1000000000, "ns"), 1);
  });

  it("falls back to raw value for unknown units", () => {
    assert.equal(convertDurToSeconds(42, "??"), 42);
  });
});

describe("isSignificant", () => {
  it("returns true when changes are clearly faster", () => {
    // changes: 10 ± 1, base: 20 ± 1 → 10 + 1 = 11 < 20
    assert.equal(isSignificant(10, 1, 20, 1), true);
  });

  it("returns true when changes are clearly slower", () => {
    // changes: 20 ± 1, base: 10 ± 1 → 20 - 1 = 19 > 10
    assert.equal(isSignificant(20, 1, 10, 1), true);
  });

  it("returns false when difference is within error margins", () => {
    // changes: 10 ± 5, base: 12 ± 5
    // 10 + 5 = 15 > 12, and 12 - 5 = 7 < 10 → both conditions false
    assert.equal(isSignificant(10, 5, 12, 5), false);
  });

  it("returns false when values are equal", () => {
    assert.equal(isSignificant(10, 1, 10, 1), false);
  });
});

describe("getCommentHash", () => {
  it("generates a hash from inputs", () => {
    const hash = getCommentHash({
      benchName: "bench1",
      package: "pkg",
      features: "feat1,feat2",
      defaultFeatures: true,
    });
    assert.equal(
      hash,
      "<!-- criterion-compare-action: bench1|pkg|feat1,feat2|true -->",
    );
  });

  it("uses delimiters to avoid collisions", () => {
    const hash1 = getCommentHash({
      benchName: "ab",
      package: "cd",
      features: "",
      defaultFeatures: true,
    });
    const hash2 = getCommentHash({
      benchName: "abcd",
      package: "",
      features: "",
      defaultFeatures: true,
    });
    assert.notEqual(hash1, hash2);
  });
});

const SAMPLE_CRITCMP_OUTPUT = `group                            base                                   changes
-----                            ----                                   -------
character module                 1.03     22.2±0.41ms        ? B/sec    1.00     21.6±0.53ms        ? B/sec
directory module – home dir      1.02     21.7±0.69ms        ? B/sec    1.00     21.4±0.44ms        ? B/sec
full prompt                      1.08     46.0±0.90ms        ? B/sec    1.00     42.7±0.79ms        ? B/sec`;

const FAKE_SHA = "abc1234def5678";

describe("convertToMarkdown", () => {
  it("produces a markdown table with header and details block", () => {
    const token = "<!-- test -->";
    const md = convertToMarkdown(SAMPLE_CRITCMP_OUTPUT, token, FAKE_SHA);

    assert.ok(md.startsWith("## Benchmark for abc1234"));
    assert.ok(md.includes(token));
    assert.ok(md.includes("<details>"));
    assert.ok(md.includes("</details>"));
    assert.ok(md.includes("| Test | Base | PR | % |"));
  });

  it("contains a row for each benchmark", () => {
    const md = convertToMarkdown(SAMPLE_CRITCMP_OUTPUT, "<!-- t -->", FAKE_SHA);

    assert.ok(md.includes("character module"));
    assert.ok(md.includes("directory module"));
    assert.ok(md.includes("full prompt"));
  });

  it("does not have leading whitespace on html tags", () => {
    const md = convertToMarkdown(SAMPLE_CRITCMP_OUTPUT, "<!-- t -->", FAKE_SHA);
    const lines = md.split("\n");

    const detailsLine = lines.find((l) => l.includes("<details>"));
    assert.equal(detailsLine, "<details>");
    const closeLine = lines.find((l) => l.includes("</details>"));
    assert.equal(closeLine, "</details>");
  });

  it("bolds significant differences", () => {
    // The "full prompt" row has a larger difference (1.08 vs 1.00)
    const md = convertToMarkdown(SAMPLE_CRITCMP_OUTPUT, "<!-- t -->", FAKE_SHA);

    // At least one row should contain bold markers
    const rows = md
      .split("\n")
      .filter((l) => l.startsWith("|") && l.includes("**"));
    assert.ok(rows.length > 0, "expected at least one row with bold markers");
  });

  it("escapes pipe characters in benchmark names", () => {
    const input = `group                            base                                   changes
-----                            ----                                   -------
name|with|pipes                  1.00     10.0±0.10ms        ? B/sec    1.00     10.0±0.10ms        ? B/sec`;

    const md = convertToMarkdown(input, "<!-- t -->", FAKE_SHA);
    assert.ok(md.includes("name\\|with\\|pipes"));
  });
});

describe("convertToTableObject", () => {
  it("returns an array of benchmark result objects", () => {
    const results = convertToTableObject(SAMPLE_CRITCMP_OUTPUT);

    assert.equal(results.length, 3);
    assert.equal(results[0].name, "character module");
    assert.ok(results[0].baseDuration);
    assert.ok(results[0].changesDuration);
    assert.ok(results[0].difference);
  });

  it("skips rows with missing data", () => {
    const input = `group    base    changes
-----    ----    -------
valid    1.00     10.0±0.10ms        ? B/sec    1.00     10.0±0.10ms        ? B/sec
`;
    const results = convertToTableObject(input);
    // Should only have the valid row, trailing empty line is skipped
    assert.equal(results.length, 1);
    assert.equal(results[0].name, "valid");
  });
});
