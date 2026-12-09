import * as parser from "../../../src/parser/parser";
import { prependToModelicaJsonPath } from '../../../src/parser/loader';
import { createModelicaJson } from "../../../scripts/generate-modelica-json";

// NOTE: if a test modelica package changes it will need to be
// manually removed to update for tests
// Packages of tests/static-data converted into tempDirPath
const testPackages = [
  "TestPackage",
  "QuotedPackage",
  "QuotedClassPackage",
  "UnicodePackage",
  "NestedChoicePackage",
];
// We need an exact match on path to test project settings
const buildingsPackage = "tests/static-data/Buildings";
const tempDirPath = "/tmp/test-linkage-widget/";

export const fullTempDirPath = `${tempDirPath}json/`;

// modelica-json writes each class at the path of its full name: the stub of
// Buildings is converted into its own directory so that it is not mixed with
// the classes of the MBL used by the test packages, and it is searched first
const stubDirPath = "/tmp/test-linkage-widget-stub/";

export const testModelicaJsonPath = [`${stubDirPath}json/`, fullTempDirPath];

/**
 * Converts the test packages, once per test run, in the jest global setup
 * (tests/global-setup.ts): the test files run in parallel workers, and a
 * conversion rewrites the files of its output directory while the other
 * workers read them
 */
export function createTestModelicaJson() {
  testPackages.forEach((name) =>
    createModelicaJson(`tests/static-data/${name}`, tempDirPath),
  );
  createModelicaJson(buildingsPackage, stubDirPath);
}

/**
 * Sets the parser to target the test modelica packages, converted by
 * createTestModelicaJson
 */
export function initializeTestModelicaJson() {
  prependToModelicaJsonPath(testModelicaJsonPath);
}

type SimpleOption = {
  name: string;
  path: string;
  options: SimpleOption[];
};

/*
 * De-normalizes options and returns the denormalized shape
 */
export function inputTree(
  optionsN: { [key: string]: parser.TemplateInput },
  rootPath: string,
): SimpleOption {
  const root = optionsN[rootPath];
  const options = root.inputs
    ? root.inputs.map((o) => inputTree(optionsN, o))
    : [];
  return { name: root.name, path: root.modelicaPath, options: options };
}
