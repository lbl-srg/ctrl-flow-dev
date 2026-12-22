/**
 * Schedules: tables of parameters built from Modelica record classes
 *
 * The record is flattened (MLS 5.6): the columns are its components and,
 * recursively, the components of its nested records. Their types, bindings
 * and attributes result from merging the modifications (MLS 7.2.3) and
 * applying the redeclarations (MLS 7.3).
 *
 * Specification: docs/schedules.md
 */

import {
  typeStore,
  Element,
  LongClass,
  ShortClass,
  Component,
  Enumeration,
  MLS_PREDEFINED_TYPES,
  isDefinition,
} from "./parser";
import { getTopLevelPackageNames } from "./loader";
import { Modification, Redeclaration } from "./modification";
import { ArraySubscript } from "./mj-types";
import { Expression, Literal, getExpression } from "./expression";
import {
  enclosingName,
  firstIdent,
  isClassName,
  isName,
  memberName,
  splitName,
} from "./names";
import { formatClassUri, parseModelicaUri } from "./modelica-uri";

type Value = Literal | Expression;

// --- Table (docs/schedules.md, "Table") ---

/** Attributes of the predefined types exported to the columns (MLS 4.9) */
const ATTRIBUTES = ["unit", "displayUnit", "min", "max", "start"] as const;

interface ComponentColumn {
  instanceName: string; // relative to the schedule record, e.g. "ctl.k"
  label: string; // description string, or name of the component
  type: string; // class after redeclaration
  value?: Value; // default binding; absent if unset
  final?: true; // the value cannot be modified
  dimensions?: Value[]; // array dimensions, ":" if unknown; absent for a scalar
  enable?: Value; // Dialog(enable=...); absent if always enabled
}

/** A component of a simple type */
export interface LeafColumn extends ComponentColumn {
  kind: "leaf";
  unit?: Value;
  displayUnit?: Value;
  min?: Value;
  max?: Value;
  start?: Value;
}

/** A nested record */
export interface RecordColumn extends ComponentColumn {
  kind: "group";
  children: Column[];
}

/** A tab or a group of the parameter dialog */
export interface DialogColumn {
  kind: "group";
  label: string;
  children: Column[];
}

export type GroupColumn = RecordColumn | DialogColumn;

export type Column = LeafColumn | GroupColumn;

export interface Cell {
  rowIndex: number;
  columnInstanceName: string; // instanceName of a LeafColumn
  value: string | number | boolean | null;
}

export interface Table {
  /** Component with the annotation __ctrlFlow(routing="configuration") */
  configuration: { instanceName: string; type: string };
  columns: Column[];
  cells: Cell[]; // filled at UI runtime
}

// --- Name lookup ---

/** Where an expression is written */
interface Scope {
  /** Class enclosing the expression */
  classPath: string;
  /** Instance of this class, relative to the schedule record: "" for the
   * record itself, undefined if the class is not instantiated */
  path?: string;
}

// Predefined enumerations, which are not in the type store (MLS 4.9.7)
const PREDEFINED_NAMES = ["StateSelect", "AssertionLevel"];

// The parser does not output the arguments of these expressions as references
// (docs/schedules.md, "Known limitations")
const OPAQUE_OPERATORS = ["function_call", "for"];

// The parser leaves a class name unresolved if the class is declared further
// in the same file. The following functions look it up again.

/** Class `name`, looked up in the class `classPath` */
function getClass(name: string, classPath: string): Element | undefined {
  return typeStore.get(name, classPath);
}

/**
 * Class which a short class definition aliases, undefined for a predefined
 * type
 */
function getAlias(element: ShortClass): Element | undefined {
  const alias = getClass(element.type, enclosingName(element.modelicaPath));
  if (!alias && !MLS_PREDEFINED_TYPES.includes(element.type)) {
    throw new Error(
      `Class ${element.type}, aliased by ${element.modelicaPath}, not found`,
    );
  }
  return alias;
}

/**
 * Base classes, without the ones excluded with __ctrlFlow(enable=false), the
 * predefined types, and the classes of the Modelica Standard Library (MLS 20),
 * which the loader skips, except Modelica.Units
 */
function getBases(
  element: LongClass,
): { base: Element; mods: Modification[] }[] {
  return element.extendsInfo.flatMap(({ element: loaded, ...extend }) => {
    if (extend.deadEnd) {
      return [];
    }
    const base = loaded ?? getClass(extend.type, element.modelicaPath);
    if (base) {
      return [{ base, mods: extend.mods ?? [] }];
    }
    if (
      MLS_PREDEFINED_TYPES.includes(extend.type) ||
      firstIdent(extend.type) === "Modelica"
    ) {
      return [];
    }
    throw new Error(
      `Base class ${extend.type} of ${element.modelicaPath} not found`,
    );
  });
}

/** True if the class has a component `ident`, declared or inherited */
function hasComponent(element: Element | undefined, ident: string): boolean {
  if (element instanceof ShortClass) {
    return hasComponent(getAlias(element), ident);
  }
  if (element instanceof LongClass) {
    return (
      !!element.elementList?.some(
        (e) => e instanceof Component && e.name === ident,
      ) || getBases(element).some(({ base }) => hasComponent(base, ident))
    );
  }
  return false;
}

/**
 * Full name of the element referenced by `name`: relative to the schedule
 * record for a component, otherwise the full class name
 * (MLS 5.3.1 Simple Name Lookup, 5.3.2 Composite Name Lookup)
 */
function resolveName(name: string, scope: Scope): string {
  if (name.startsWith(".")) {
    return name.slice(1); // MLS 5.3.3 Global Name Lookup
  }
  const [ident, ...rest] = splitName(name);
  if (
    scope.path !== undefined &&
    hasComponent(typeStore.get(scope.classPath), ident)
  ) {
    return memberName(scope.path, name);
  }
  if (
    getTopLevelPackageNames().has(ident) ||
    PREDEFINED_NAMES.includes(ident)
  ) {
    return name;
  }
  const element = typeStore.get(ident, scope.classPath);
  if (!element) {
    throw new Error(`${name} not found in ${scope.classPath}`);
  }
  if (element instanceof Component && !element.isConstant) {
    throw new Error(
      `${name} in ${scope.classPath} refers to ${element.modelicaPath}, ` +
        `which is not a constant (MLS 5.3.1)`,
    );
  }
  const path =
    element.elementType === "import_clause"
      ? (element as Element & { value: string }).value
      : element.modelicaPath;
  return [path, ...rest].join(".");
}

/** Expression with all its references resolved in the scope it is written in */
function resolve(value: Value, scope: Scope): Value {
  if (typeof value === "string") {
    return isName(value) ? resolveName(value, scope) : value;
  }
  if (typeof value !== "object" || OPAQUE_OPERATORS.includes(value.operator)) {
    return value;
  }
  return {
    operator: value.operator,
    operands: value.operands.map((operand) => resolve(operand, scope)),
  };
}

function resolveSubscripts(subscripts: ArraySubscript[], scope: Scope) {
  return subscripts.map(({ expression, colon_op }) =>
    colon_op ? ":" : resolve(getExpression(expression), scope),
  );
}

// --- Modification environment (MLS 7.2.2) ---

/**
 * Modification of an element at one level: in its declaration, or in a
 * modifier of an enclosing component or class. A modification environment is
 * a list of them, from the outermost to the innermost: the first one which
 * provides a value or an attribute applies (MLS 7.2.3).
 */
interface Argument {
  scope: Scope;
  /** Modifications of the elements of the element */
  mods: Modification[];
  /** Binding. The function returns undefined if the element is part of a
   * record bound to an expression which is not a name. */
  value?: () => Value | undefined;
  final?: boolean;
  redeclaration?: Omit<Redeclaration, "routing"> & {
    routing?: string;
    /** Only for a redeclaration as an element */
    component?: Component;
  };
  /** Components redeclared as elements of a class */
  redeclares?: Component[];
}

function bindingOf(value: Value | undefined, scope: Scope) {
  return value === undefined ? undefined : () => resolve(value, scope);
}

function declarationArgument(component: Component, scope: Scope): Argument {
  return {
    scope,
    mods: component.mod?.mods ?? [],
    value: bindingOf(component.mod?.value, scope),
    final: component.final,
  };
}

/** Argument of the element `ident`, for each level modifying it */
function getArguments(environment: Argument[], ident: string): Argument[] {
  return environment.flatMap(({ scope, mods, value, redeclares }) => {
    const result: Argument[] = [];
    if (value) {
      // x = y is the same as x.a = y.a for each element a (MLS 7.2.3)
      result.push({
        scope,
        mods: [],
        value: () => {
          const record = value();
          return typeof record === "string" && isName(record)
            ? memberName(record, ident)
            : undefined;
        },
      });
    }
    redeclares
      ?.filter(({ name }) => name === ident)
      .forEach((component) =>
        result.push({
          ...declarationArgument(component, scope),
          redeclaration: {
            type: component.type,
            arraySubscripts: component.arraySubscripts,
            constraintMods: component.constraintMods ?? [],
            routing: component.routing,
            component,
          },
        }),
      );
    mods.forEach((mod) => {
      const [first, ...rest] = splitName(mod.name);
      if (first !== ident) {
        return;
      }
      if (rest.length) {
        // a.b = 1 is the same as a(b = 1) (MLS 7.2.4 Single Modification)
        const nested = Object.assign(Object.create(mod), {
          name: rest.join("."),
        });
        result.push({ scope, mods: [nested] });
        return;
      }
      result.push({
        scope,
        mods: mod.mods,
        value: bindingOf(mod.value, scope),
        final: mod.final,
        redeclaration: mod.redeclaration,
      });
    });
    return result;
  });
}

/** Modification environment of a component (MLS 7.3.2 Constraining Type) */
function mergeDeclaration(
  outer: Argument[],
  component: Component,
  scope: Scope,
): Argument[] {
  const declaration = declarationArgument(component, scope);
  const constraint = { scope, mods: component.constraintMods ?? [] };
  const index = outer.findIndex(({ redeclaration }) => redeclaration);
  if (index === -1) {
    return [...outer, declaration, constraint];
  }
  // The modifications of a replaced declaration do not apply to the new one,
  // except the ones of the constraining type: if the original declaration has
  // no constraining clause, they are the ones of this declaration.
  const replaced = (argument: Argument): Argument[] =>
    argument.redeclaration
      ? [{ scope: argument.scope, mods: argument.redeclaration.constraintMods }]
      : [argument];
  return [
    ...outer.slice(0, index + 1),
    ...replaced(outer[index]),
    ...outer.slice(index + 1).flatMap(replaced),
    component.constraintMods ? constraint : declaration,
  ];
}

/**
 * Levels of the modifications of a short class definition. Its modifiers are
 * written in the scope of the enclosing class (MLS 4.6.1).
 */
function shortClassArguments(element: ShortClass): Argument[] {
  const scope = { classPath: enclosingName(element.modelicaPath) };
  const constraintMods = element.constraintMods ?? [];
  // The modifications of the constraining clause come first in `mods`
  const mods = (element.mods ?? []).slice(constraintMods.length);
  return [
    { scope, mods },
    { scope, mods: constraintMods },
  ];
}

// --- Flattening ---

interface Member {
  /** Original declaration */
  component: Component;
  /** Scope of the original declaration */
  scope: Scope;
  /** Modifications from outside the original declaration */
  outer: Argument[];
}

/**
 * Components of a record, with the inherited ones (MLS 7.1 Inheritance)
 *
 * @param path - Instance of the record, see Scope.path
 * @param environment - Modification environment of the record
 */
function getMembers(
  record: Element | undefined,
  path: string,
  environment: Argument[],
): Member[] {
  if (record instanceof ShortClass) {
    return getMembers(getAlias(record), path, [
      ...environment,
      ...shortClassArguments(record),
    ]);
  }
  if (!(record instanceof LongClass)) {
    return [];
  }
  const classRedeclaration = environment
    .flatMap(({ mods }) => mods)
    .find((mod) => mod.redeclare !== undefined && !mod.redeclaration);
  if (classRedeclaration) {
    throw new Error(
      `Redeclaration of the class ${classRedeclaration.name} in a modifier ` +
        `of ${record.modelicaPath} is not supported`,
    );
  }
  const scope = { classPath: record.modelicaPath, path };
  const components = (record.elementList ?? []).filter(
    (e): e is Component => e instanceof Component,
  );
  const redeclares = components.filter(({ isRedeclare }) => isRedeclare);
  const members = new Map<string, Member>();
  components
    .filter(({ isRedeclare }) => !isRedeclare)
    .forEach((component) =>
      members.set(component.name, {
        component,
        scope,
        outer: getArguments(environment, component.name),
      }),
    );
  getBases(record).forEach(({ base, mods }) =>
    getMembers(base, path, [
      ...environment,
      { scope, mods: [], redeclares },
      { scope, mods },
    ]).forEach((member) => {
      // Elements inherited several times are identical (MLS 7.1)
      if (!members.has(member.component.name)) {
        members.set(member.component.name, member);
      }
    }),
  );
  redeclares.forEach(({ name }) => {
    if (!members.has(name)) {
      throw new Error(
        `${name} is redeclared in ${record.modelicaPath} but not inherited`,
      );
    }
  });
  return [...members.values()];
}

/** True if `element` is a record, or a short class definition of a record */
function isRecord(element: Element | undefined): boolean {
  return element instanceof ShortClass
    ? isRecord(getAlias(element))
    : element?.elementType === "record";
}

// Types derived from a predefined type are short class definitions: the parser
// does not support the long form `type T extends Real; end T;`

/** True for an enumeration and for a type derived from a predefined type */
function isSimpleType(element: Element | undefined): boolean {
  return element instanceof ShortClass
    ? MLS_PREDEFINED_TYPES.includes(element.type) ||
        isSimpleType(getAlias(element))
    : element instanceof Enumeration;
}

/** Array dimensions of a type, as `type V = Real[3]` (MLS 4.6.1) */
function getTypeDimensions(element: Element | undefined): Value[] {
  if (!(element instanceof ShortClass)) {
    return [];
  }
  const scope = { classPath: enclosingName(element.modelicaPath) };
  return [
    ...resolveSubscripts(element.arraySubscripts, scope),
    ...getTypeDimensions(getAlias(element)),
  ];
}

/** Modifications in the definition of a simple type and of its base types */
function getTypeArguments(element: Element | undefined): Argument[] {
  return element instanceof ShortClass
    ? [...shortClassArguments(element), ...getTypeArguments(getAlias(element))]
    : [];
}

/** Value of the outermost modification with a binding */
function getBinding(environment: Argument[]): Value | undefined {
  return environment.find(({ value }) => value)?.value!();
}

/** Component of the schedule record or of a nested record, after flattening */
interface Instance {
  environment: Argument[];
  type: string;
  /** Declaration of the description and of the Dialog annotation. A
   * redeclaration in a modifier has none of its own (MLS 7.3). */
  declaration: { component: Component; scope: Scope };
  dimensions: ArraySubscript[];
  dimensionScope: Scope;
}

function getInstance({ component, scope, outer }: Member): Instance {
  const redeclared = outer.find(({ redeclaration }) => redeclaration);
  const asElement = outer.find(({ redeclaration }) => redeclaration?.component);
  // The array dimensions are preserved if not redeclared (MLS 7.3)
  const withDimensions = outer.find(
    ({ redeclaration }) => redeclaration?.arraySubscripts.length,
  );
  const type = redeclared?.redeclaration!.type ?? component.type;
  return {
    environment: mergeDeclaration(outer, component, scope),
    type: getClass(type, scope.classPath)?.modelicaPath ?? type,
    declaration: asElement
      ? {
          component: asElement.redeclaration!.component!,
          scope: asElement.scope,
        }
      : { component, scope },
    dimensions:
      withDimensions?.redeclaration!.arraySubscripts ??
      component.arraySubscripts,
    dimensionScope: withDimensions?.scope ?? scope,
  };
}

/**
 * Column of a component, undefined if it is not part of the schedule
 *
 * @param path - Instance of the enclosing record, see Scope.path
 * @param isFinal - True if the enclosing record is final
 */
function buildColumn(
  member: Member,
  path: string,
  isFinal: boolean,
): LeafColumn | RecordColumn | undefined {
  const { component } = member;
  const { environment, type, declaration, dimensions, dimensionScope } =
    getInstance(member);
  const { component: declared } = declaration;
  if (component.outer || component.deadEnd || declared.deadEnd) {
    return undefined;
  }
  const instanceName = memberName(path, component.name);
  const element = typeStore.get(type);

  // All elements of a final element are also final (MLS 7.2.6)
  const final =
    isFinal ||
    component.isConstant ||
    declared.isConstant ||
    environment.some((argument) => argument.final);
  const value = getBinding(environment);
  const allDimensions = [
    ...resolveSubscripts(dimensions, dimensionScope),
    ...getTypeDimensions(element),
  ];
  const column: ComponentColumn = {
    instanceName,
    label: declared.description || component.description || component.name,
    type,
    ...(value !== undefined && { value }),
    ...(final && { final }),
    ...(allDimensions.length > 0 && { dimensions: allDimensions }),
    ...(declared.enable !== undefined &&
      declared.enable !== true && {
        enable: resolve(declared.enable, declaration.scope),
      }),
  };

  if (isRecord(element)) {
    return {
      kind: "group",
      ...column,
      children: buildColumns(
        getMembers(element, instanceName, environment),
        instanceName,
        final,
      ),
    };
  }
  if (!MLS_PREDEFINED_TYPES.includes(type) && !isSimpleType(element)) {
    throw new Error(
      `The type ${type} of ${component.modelicaPath} is ` +
        (element ? "neither a simple type nor a record" : "not found"),
    );
  }
  const typeEnvironment = [...environment, ...getTypeArguments(element)];
  const leaf: LeafColumn = { kind: "leaf", ...column };
  ATTRIBUTES.forEach((attribute) => {
    const attributeValue = getBinding(
      getArguments(
        // The binding of the component is not the one of its attributes
        typeEnvironment.map(({ scope, mods }) => ({ scope, mods })),
        attribute,
      ),
    );
    if (attributeValue !== undefined) {
      leaf[attribute] = attributeValue;
    }
  });
  return leaf;
}

// Default values of Dialog(tab=..., group=...) (MLS 18.10, Annotation 18.21)
const DEFAULT_TAB = "General";
const DEFAULT_GROUP = "";

/**
 * Columns of a record: the components of the default tab and group come
 * first, then the groups and the tabs, each tab with its own groups
 */
function buildColumns(
  members: Member[],
  path: string,
  isFinal: boolean,
): Column[] {
  const columns: Column[] = [];
  const dialogColumns = new Map<string, DialogColumn>();
  const groups: { parent: Column[]; column: DialogColumn }[] = [];

  const getDialogColumn = (parent: Column[], key: string[], label: string) => {
    const id = JSON.stringify(key);
    let column = dialogColumns.get(id);
    if (!column) {
      column = { kind: "group", label, children: [] };
      dialogColumns.set(id, column);
      groups.push({ parent, column });
    }
    return column.children;
  };

  members.forEach((member) => {
    const column = buildColumn(member, path, isFinal);
    if (!column) {
      return;
    }
    const { component } = getInstance(member).declaration;
    const tab = component.tab || DEFAULT_TAB;
    const group = component.group;
    let parent = columns;
    if (tab !== DEFAULT_TAB) {
      parent = getDialogColumn(parent, [tab], tab);
    }
    if (group !== DEFAULT_GROUP) {
      parent = getDialogColumn(parent, [tab, group], group);
    }
    parent.push(column);
  });
  groups.forEach(({ parent, column }) => parent.push(column));
  return columns;
}

/**
 * Component providing the configuration parameters
 * (docs/schedules.md, "Configuration record")
 */
function getConfiguration(
  members: Member[],
  recordName: string,
): Table["configuration"] {
  const ROUTING = '"configuration"'; // as written
  const annotation = `__ctrlFlow(routing=${ROUTING})`;
  const annotated = members.filter(({ component, outer }) => {
    if (outer.some(({ redeclaration }) => redeclaration?.routing)) {
      throw new Error(
        `${component.name} in ${recordName}: __ctrlFlow(routing=...) must be ` +
          `on the original declaration, not on a redeclaration`,
      );
    }
    return component.routing === ROUTING;
  });
  if (annotated.length !== 1) {
    const names = annotated.map(({ component }) => component.name).join(", ");
    throw new Error(
      `${recordName} must have exactly one component with the annotation ` +
        `${annotation}, found: ${names || "none"}`,
    );
  }
  const { component } = annotated[0];
  const { type, declaration } = getInstance(annotated[0]);
  if (component.deadEnd || declaration.component.deadEnd) {
    throw new Error(
      `${component.name} in ${recordName}: ${annotation} cannot be combined ` +
        `with __ctrlFlow(enable=false)`,
    );
  }
  if (!isRecord(typeStore.get(type))) {
    throw new Error(
      `${component.name} in ${recordName} has the annotation ${annotation} ` +
        `but its type ${type} is not a record`,
    );
  }
  return { instanceName: component.name, type };
}

/** Table of the parameters of a record class */
export function buildParameterTable(className: string): Table {
  const element = typeStore.get(className);
  if (!element) {
    throw new Error(`Class ${className} not found`);
  }
  if (!isRecord(element)) {
    throw new Error(`${className} is not a record`);
  }
  const members = getMembers(element, "", []);
  return {
    configuration: getConfiguration(members, className),
    columns: buildColumns(members, "", false),
    cells: [],
  };
}

/**
 * Schedule of a template
 *
 * @param uri - URI in the annotation __ctrlFlow(schedule={...}) of the template
 * @returns The table, with the URI in the recommended form
 */
export function buildSchedule(uri: string): { uri: string; table: Table } {
  const source = parseModelicaUri(uri);
  if (source.kind === "class") {
    return {
      uri: formatClassUri(source.className),
      table: buildParameterTable(source.className),
    };
  }
  const segment = source.path[0];
  const element = isClassName(segment)
    ? typeStore.get(memberName(source.packageName, segment))
    : undefined;
  if (element && isDefinition(element.elementType)) {
    throw new Error(
      `${segment} is a class in ${source.packageName}: it cannot be the ` +
        `second segment of a URI (MLS 13.6). The URI of a class is ` +
        `${formatClassUri("<class name>")}`,
    );
  }
  throw new Error(
    "A resource as the source of a schedule is not supported yet",
  );
}
