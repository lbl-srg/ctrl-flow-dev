/**
 * Schedules (docs/schedules.md)
 */
import { createModelicaJson } from "../../../scripts/generate-modelica-json";
import { prependToModelicaJsonPath } from "../../../src/parser/loader";
import { loadPackage, getOptions, getTemplates } from "../../../src/parser";
import { findElement } from "../../../src/parser/parser";
import { parseStringArray } from "../../../src/parser/expression";
import {
  buildSchedule,
  Column,
  RecordColumn,
  LeafColumn,
  Table,
} from "../../../src/parser/schedule";
import { Template } from "../../../src/parser/template";
import { fullTempDirPath } from "./utils";

const P = "SchedulePackage";
const URI = `modelica:/${P}.Schedule`;

let table: Table;
const columns: { [instanceName: string]: LeafColumn | RecordColumn } = {};

function collect(list: Column[]) {
  list.forEach((column) => {
    if ("instanceName" in column) {
      columns[column.instanceName] = column;
    }
    if (column.kind === "group") {
      collect(column.children);
    }
  });
}

/** Names of the columns, as ["x", ["T", ["y"]]] */
function layout(list: Column[]): any[] {
  return list.map((column) =>
    "instanceName" in column
      ? column.instanceName
      : [column.label, layout(column.children)],
  );
}

describe("Schedules", () => {
  beforeAll(() => {
    createModelicaJson(
      "tests/static-data/SchedulePackage",
      "/tmp/test-linkage-widget/",
    );
    prependToModelicaJsonPath([fullTempDirPath]);
    loadPackage(P);
    table = buildSchedule(URI).table;
    collect(table.columns);
  });

  it("keys the schedules by URI, in the recommended form", () => {
    expect(
      getTemplates().map(({ modelicaPath, scheduleUris }) => [
        modelicaPath,
        scheduleUris,
      ]),
    ).toEqual([
      [`${P}.Template`, [URI]],
      [`${P}.DeprecatedUri`, [URI]],
    ]);
    expect(getOptions().scheduleOptions).toEqual({ [URI]: table });
  });

  it("finds the configuration, inherited and redeclared", () => {
    expect(table.configuration).toEqual({
      instanceName: "con",
      type: `${P}.ConfB`,
    });
  });

  it.each<[string, string, object]>([
    ["does not apply a modifier to nested records", "a.sub.x", { value: 1 }],
    ["refers to the instance, not to its value", "a.y", { value: "a.x" }],
    [
      "resolves the references of Dialog.enable",
      "a.z",
      { value: 0, enable: { operator: ">", operands: ["a.x", 0] } },
    ],
    ["applies nested modifiers", "b.sub.y", { value: 20 }],
    ["applies modifiers with a dotted name", "g.sub.y", { value: "x" }],
    ["applies redeclarations", "c.sub", { type: `${P}.LeafB` }],
    ["includes the elements of the new type", "c.sub.z", { value: 5 }],
    ["applies final modifiers", "d.x", { value: 11, final: true }],
    ["applies the modifiers of extends", "e.x", { value: 30 }],
    ["applies the nested modifiers of extends", "e.sub.y", { value: 40 }],
    ["applies the bindings of records", "h.sub.x", { value: "a.sub.x" }],
    ["leaves the elements of other bound records unset", "i.sub.x", {}],
    ["keeps the modifiers of the declaration", "j.sub.x", { value: 7 }],
    ["drops them if there is a constraining clause", "j.con.x", { value: 9 }],
    ["keeps the ones of the constraining clause", "j.con.y", { value: 8 }],
    [
      "keeps the binding of the declaration",
      "j.bin",
      { type: `${P}.Length`, value: 4, min: 0, unit: '"m"' },
    ],
    ["applies modifiers of attributes", "f.x", { value: 1, min: 5 }],
    ["applies short class definitions", "s.x", { value: 5 }],
    ["propagates final to the elements", "l.x", { value: 1, final: true }],
    [
      "keeps the attributes of a parameter with a binding",
      "q",
      { value: 1, min: 0, unit: '"Pa"' },
    ],
    ["keeps final parameters", "p", { value: 1, final: true }],
    ["resolves package constants", "o", { value: `${P}.k`, final: true }],
    ["exports the dimensions", "v", { value: "{1,2}", dimensions: [2] }],
    [
      "orders the dimensions: name, clause, type",
      "w",
      { type: `${P}.Vector`, dimensions: [2, ":", 3], unit: '"m"', min: 0 },
    ],
    [
      "applies redeclarations as elements",
      "r",
      {
        label: "Redeclaration",
        type: `${P}.Length`,
        value: 6,
        min: 1,
        unit: '"m"',
        enable: { operator: "==", operands: ["con.mod", `${P}.Mode.on`] },
      },
    ],
  ])("%s", (_, instanceName, expected) => {
    const { children, ...column } = columns[instanceName] as any;
    expect(column).toEqual({
      kind: children ? "group" : "leaf",
      instanceName,
      label: expect.any(String),
      type: children ? expect.any(String) : "Real",
      ...expected,
    });
  });

  it("nests the groups in the tabs, without the disabled components", () => {
    const names = layout(table.columns);
    expect(names.slice(names.indexOf("w") + 1)).toEqual([
      "t4",
      "con",
      "e",
      "r",
      ["T", ["t2", ["G", ["t1"]]]],
      ["G", ["t3"]],
    ]);
  });

  it.each([
    [`modelica:/${P}.None`, "not found"],
    [`modelica:/${P}.Template`, "is not a record"],
    [`modelica:/${P}.'a%2Fb'`, "quoted class identifier"],
    [`https://${P}.Schedule`, "Not a URI of the modelica scheme"],
    // Former format
    [`modelica://${P}/Invalid/NoConfiguration.mo`, "Invalid is a class in"],
    [`modelica:/${P}/Resources/Schedule.xlsx`, "not supported yet"],
    [`modelica:/${P}.Invalid.NoConfiguration`, "found: none"],
    [`modelica:/${P}.Invalid.SeveralConfigurations`, "found: con2, con"],
    [`modelica:/${P}.Invalid.ConfigurationNotRecord`, "Real is not a record"],
    [`modelica:/${P}.Invalid.ConfigurationDisabled`, "cannot be combined"],
    [`modelica:/${P}.Invalid.ConfigurationRedeclared`, "original declaration"],
    [`modelica:/${P}.Invalid.UnknownReference`, "unknown not found in"],
    [`modelica:/${P}.Invalid.ClassRedeclaration`, "class R"],
  ])("rejects %s", (uri, message) => {
    expect(() => buildSchedule(uri)).toThrow(message);
  });

  it("stops on an invalid schedule, with the template and the URI", () => {
    const template = new Template(findElement(`${P}.InvalidTemplate`)!);
    expect(() => template.scheduleOptions).toThrow(
      `Invalid schedule modelica:/${P}.None in ${P}.InvalidTemplate`,
    );
  });

  it("parses arrays of string literals", () => {
    expect(parseStringArray(String.raw`{"a,b", "c\"}\?"}`)).toEqual([
      "a,b",
      'c"}?',
    ]);
    ["{}", '"a"', '{"a" "b"}', "{a}"].forEach((text) =>
      expect(() => parseStringArray(text)).toThrow("Not an array of string"),
    );
  });
});
