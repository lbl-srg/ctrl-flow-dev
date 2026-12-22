/**
 * The parser extracts modelica-json with the goal of finding each point of 'input' in modelica-json.
 * Various structures in modelica are generically converted to 'elements', with each specific structure
 * implemented as a class that extends the 'Element' base class.
 *
 * The parser also keeps a store of type definitions, so that as json is unpacked and converted to
 * an 'Element' that element is available if referenced by another piece of modelica-json.
 */

import {
  findPackageEntryPoints,
  getRootPackage,
  getTopLevelPackageNames,
  loader,
  TEMPLATE_LIST,
  PACKAGE_LIST,
} from "./loader";
import { Template } from "./template";
import {
  createModification,
  Modification,
  getModificationList,
} from "./modification";

import {
  Literal,
  Expression,
  getExpression,
} from "./expression";
import * as mj from "./mj-types";
import { enclosingName, firstIdent, lastIdent, splitName } from "./names";

export const EXTEND_NAME = "__extend";
const PROJECT_PATH = "Buildings.Templates.Data.AllSystems";

export const MLS_PREDEFINED_TYPES = ["String", "Boolean", "Real", "Integer"];
export const MLS_SPECIALIZED_CLASSES = [
  "block",
  "class",
  "connector",
  "model",
  "package",
  "record",
  "type",
];
const ELEMENT_TYPES = [
  ...MLS_SPECIALIZED_CLASSES, // Modelica specialized classes
  ...MLS_SPECIALIZED_CLASSES.map((c) => `${c}-short`), // Modelica specialized classes as short class definitions
  "component_clause", // Local typing for parsing purposes
  "extends_clause",
  "import_clause",
] as const;
const TEMPLATE_CLASSES: ElementType[] = ["block", "model"]; // Specialized classes that may be used as templates

type ElementType = (typeof ELEMENT_TYPES)[number];

export const isInputGroup = (elementType: ElementType | undefined): boolean =>
  ["model", "block", "package"].some((el) => elementType?.includes(el));

export const isDefinition = (elementType: ElementType): boolean =>
  !["component_clause", "import_clause"].includes(elementType);

export const isPredefinedType = (path: string) =>
  MLS_PREDEFINED_TYPES.includes(path);

class Store {
  _store: Map<string, any> = new Map();
  // Candidate paths whose load attempt (_load) already failed. The store
  // itself keeps growing as files are parsed, so it is always checked
  // positively first; this set only short-circuits repeated file lookup and
  // construction attempts for candidates known not to load (#600).
  _loadFailures: Set<string> = new Set();

  clearLoadFailures(): void {
    this._loadFailures.clear();
  }

  // Fully reset parsing state (used by tests). Constructed-file dedupe shares
  // the store's lifecycle: a File's elements live in the store, so an emptied
  // store must also forget which files were already constructed.
  clear(): void {
    this._store.clear();
    this._loadFailures.clear();
    constructedFiles.clear();
  }

  set(path: string, element: Element): boolean {
    if (!this.has(path)) {
      this._store.set(path, element);
      return true;
    }
    return false;
  }

  _get(path: string): Element | undefined {
    if (this._store.has(path)) {
      return this._store.get(path);
    } else {
      // walk inheritance chain to attempt to find correct element
      const name = lastIdent(path);
      const basePath = enclosingName(path);

      // avoid infinite recursion
      if (basePath !== path) {
        let element = typeStore.get(basePath, "", false); // base paths SHOULD be loaded
        while (element && isInputGroup(element.elementType)) {
          element = element as LongClass;
          const childElements = (element as LongClass).elementList;
          const matchedElement = childElements?.find((e) => e.name === name);
          if (matchedElement) {
            return matchedElement;
          }

          element = (element as LongClass).extendElement;
        }
      }
    }
  }

  /**
   * Given a path and base, attempts to retrieve from the store map.
   *
   * If load is true, if a type is not found in the store attempt to load
   * the corresponding file into the store, then return the loaded results
   */
  get(path: string, basePath: string = "", load: boolean = true) {
    if (isPredefinedType(path) || path === "") {
      return;
    }

    const paths = this._generatePaths(path, basePath);

    for (const p of paths) {
      const e = this._get(p);
      if (e) {
        return e;
      }
    }

    // Attempt to load
    if (load) {
      const candidates = paths.filter((p) => !this._loadFailures.has(p));
      const { path: loadedPath } = this._load(candidates);
      if (!loadedPath) {
        candidates.forEach((p) => this._loadFailures.add(p));
        return; // PUNCH-OUT! File not found
      }
      // Candidates tried (and rejected) before the successful one also failed
      candidates
        .slice(0, candidates.indexOf(loadedPath))
        .forEach((p) => this._loadFailures.add(p));
      return this._get(loadedPath);
    }
  }

  /**
   * This needs to match the lookup behavior for modelica type references
   * where it is able to follow an order of searching based on the type. Full rules
   * are defined here: https://mbe.modelica.university/components/packages/lookup/
   *
   * TODO: convert this so it returns an iterator
   */
  _generatePaths(path: string, basePath: string): Array<string> {
    // A path whose first segment names a top-level loaded package is already
    // fully qualified: prefixing it with enclosing scopes can only produce
    // bogus candidates that fuzzy-resolve to unrelated files (#600).
    // LIMITATION: per MLS lookup rules a nested class named after a top-level
    // package (e.g. a local class "Buildings") would shadow it; such a reference
    // is misresolved here — but it already failed before this shortcut existed,
    // and the pattern is not used in MBL.
    const firstSegment = path && firstIdent(path);
    if (firstSegment && getTopLevelPackageNames().has(firstSegment)) {
      return [path];
    }

    const splitBasePath = basePath ? splitName(basePath) : [];

    const pathList: string[] = [];
    while (splitBasePath.length > 0) {
      pathList.push(`${splitBasePath.join(".")}.${path}`);
      splitBasePath.pop();
    }

    pathList.push(path);

    return pathList;
  }

  // helper method to find the element with the most complete matching path
  _findPathMatch(file: File, path: string): Element | undefined {
    let topCount = 0;
    let element: Element | undefined;
    // type not found, check file elements for the file that matches the most
    // segments of the provided path and return that? Or deal with this internally?
    file.elementList.map((e) => {
      // find the element that matches as much as the path as possible
      let pathCount = 0;
      const pList = splitName(e.modelicaPath);
      pList.forEach((segment, i) => {
        if (segment !== undefined && pList[i] === undefined) {
          pathCount = pList[i] === segment ? pathCount + 1 : pathCount;
        }
      });
      if (pathCount > topCount) {
        topCount = pathCount;
        element = e;
      }
    });

    return element;
  }

  /**
   * Interacts with loader
   *
   * Feeds list of paths and returns the found file and the path that found it
   */
  _load(paths: Array<string>): Partial<{ file: File; path: string }> {
    // not found, attempt to load from json
    for (const p of paths) {
      const file = getFile(p);

      if (file && this.has(p)) {
        return { file, path: p };
      }
    }

    return {};
  }

  /**
   * Attempts to find an element. Does NOT error if a path is not found
   */
  find(path: string, context = "") {
    return this.get(path, context, false);
  }

  has(path: string): boolean {
    return this._store.has(path);
  }
}

export const typeStore = new Store();

// expects an absolute path
export const findElement = (modelicaPath: string) => {
  return typeStore.find(modelicaPath);
};

function assertType(type: string) {
  if (!MLS_PREDEFINED_TYPES.includes(type) && !typeStore.has(type)) {
    throw new Error(`${type} not defined`);
  }
}

/**
 * Inputs of the project settings: the class of the project settings and its
 * elements. The templates only reference them through outer components
 * (docs/selection-keys.md, rule 1).
 */
export function getProjectInputs(): { [key: string]: TemplateInput } {
  const allSystems = typeStore.find(PROJECT_PATH);
  return (allSystems?.getInputs() ?? {}) as { [key: string]: TemplateInput };
}

export interface TemplateInput {
  type: string;
  name: string;
  modelicaPath: string;
  visible: boolean;
  inputs?: string[];
  group?: Literal | string;
  tab?: string;
  value?: any;
  enable?: any;
  modifiers?: Modification[];
  choiceModifiers?: { [key: string]: Modification[] };
  /** Modifications of the constraining clause of a replaceable element: only
   * these apply to a redeclaration (MLS 7.3.2). Undefined if there is no
   * constraining clause. */
  constrainingModifiers?: Modification[];
  elementType: ElementType;
  /** See Element.kindOfClass */
  kindOfClass?: string;
  replaceable?: boolean;
  /** True if value is a binding to a record type component */
  recordBinding?: boolean;
}

// Additional properties for replaceable elements
interface Replaceable extends Element {
  choices?: string[];
  choiceMods?: { [key: string]: Modification[] };
  constraint?: Element;
  /** See TemplateInput.constrainingModifiers */
  constraintMods?: Modification[];
  mods?: Modification[];
  value?: any;
}

// Utility function to handle replaceable elements (classes or instances)
function initializeReplaceable(
  instance: Replaceable,
  definition: any,
  basePath: string,
) {
  instance.choices = [];
  instance.choiceMods = {};
  instance.mods = [];

  // Schema for replaceable elements:
  // - 'type' stores the actual/aliased type
  // - 'value' is "" if no binding (=) is provided, or the binding value for components
  //
  // For replaceable components:
  // - 'type' = declared type (already set by Component constructor)
  // - 'value' = undefined if no binding, or the binding value if present
  //
  // For short class definitions:
  // - 'type' = aliased type (already set by ShortClass constructor)
  // - 'value' = undefined
  // For short classes: type contains the aliased type, value is undefined (set in ShortClass constructor)

  // Handle constraining-clause clause if present
  if (definition.constraining_clause) {
    // From MLS: description of replaceable elements is
    // - within class-definition | component-clause if there is no constraining-clause
    //   (it is then already handled by the constructor of the caller class)
    // - at the same level of class-definition | component-clause if there is a constraining-clause
    const descriptionBlock = definition.description;
    instance.description = descriptionBlock?.description_string || "";
    instance.annotation = createAnnotationModifications(
      descriptionBlock,
      basePath,
      instance.type,
    );

    const constraintDef = definition.constraining_clause;
    instance.constraint = typeStore.get(
      constraintDef.name,
      basePath,
    ) as Element;
    instance.constraintMods = [];
    if (constraintDef?.class_modification) {
      // Use instance.modelicaPath (the component's full path) for modifier keys,
      // not basePath (the parent class path)
      instance.constraintMods = getModificationList(
        constraintDef,
        instance.modelicaPath,
        instance.constraint.modelicaPath,
      );
      instance.mods = [...instance.mods, ...instance.constraintMods];
    }
  }

  const choices = instance.annotation.find(
    (m) => m.name === "choices",
  ) as Modification;

  if (choices) {
    choices.mods.map((choice) => {
      if (choice.value) {
        instance.choices!.push(choice.value as string);
        if (choice.mods.length > 0) {
          instance.choiceMods![choice.value] = choice.mods;
        }
      } else {
        throw new Error("Malformed 'Choices' specified");
      }
    });
  }
}

// Utility function to handle replaceable elements (classes or instances)
function getReplaceableInputs(
  inputs: { [key: string]: TemplateInput },
  recursive: boolean,
  instance: Replaceable,
): { [key: string]: TemplateInput } {
  if (instance.modelicaPath in inputs) {
    return inputs;
  }

  // if an annotation has been provided, use the choices from that annotation
  // otherwise fallback to using the parameter type
  let choiceTypes = instance.choices;
  let choiceMods = instance.choiceMods;

  // ultimately, fall back fallback to using the instance type
  if (!choiceTypes?.length) {
    choiceTypes = [instance.type];
  }

  const spoofTemplateInput: TemplateInput = {
    type: "Real",
    name: "temperature",
    modelicaPath: "MyModel.temperature",
    visible: true,
    elementType: "model",
  };

  inputs[instance.modelicaPath] = {
    modelicaPath: instance.modelicaPath,
    type: instance.type,
    value: instance.value,
    name: instance.description,
    inputs: choiceTypes,
    group: instance.group,
    tab: instance.tab,
    visible: setInputVisible(spoofTemplateInput, instance),
    modifiers: instance.mods,
    elementType: instance.elementType,
    enable: instance.enable,
    choiceModifiers: choiceMods,
    constrainingModifiers: instance.constraintMods,
    replaceable: instance.replaceable,
    ...(instance.kindOfClass && { kindOfClass: instance.kindOfClass }),
  };

  if (recursive) {
    choiceTypes?.map((c) => {
      const typeInstance = typeStore.get(c) || null;
      if (typeInstance) {
        inputs = typeInstance.getInputs(inputs);
      }
    });
  }

  return inputs;
}

export abstract class Element {
  modelicaPath = "";
  name = "";
  type = "";
  description = "";
  entryPoint = false;
  duplicate = false;
  elementType!: ElementType;
  /** Class prefixes of a class definition without `partial`, as "model" or
   * "expandable connector" (docs/selection-keys.md, "Values"). Undefined for
   * other elements. */
  kindOfClass?: string;
  replaceable: boolean = false;
  /** Never synthesized to `false`: undefined marks a non-selectable composite
   * group whose children remain live, while a defined `false` (or an
   * expression evaluating to false) only comes from an explicit
   * Dialog(enable=...) annotation and disables the whole subtree
   * client-side. */
  enable?: Expression | boolean;
  annotation: Modification[] = [];
  deadEnd = false;
  final = false;
  inner: boolean | null = null;
  outer: boolean | null = null;
  isProtected?: true;
  tab = "";
  group = "";

  abstract getInputs(
    inputs?: { [key: string]: TemplateInput },
    recursive?: boolean,
  ): { [key: string]: TemplateInput };

  registerPath(path: string, type: string = ""): boolean {
    const isSet = typeStore.set(path, this);

    if (type) {
      typeStore.get(type);
    }
    this.duplicate = !isSet;
    return isSet;
  }

  get baseType(): string {
    return enclosingName(this.modelicaPath);
  }

  /**
   * The linkage keyword annotation is used to override any logic around 'enable'
   *
   * This should only be called after the annotation has attempted to be parsed!
   */
  getLinkageKeywordValue(): boolean | undefined {
    if (this.annotation) {
      const linkageKeyword = "__ctrlFlow";
      const linkageAnnotation = this.annotation.find(
        (m) => m.name === linkageKeyword,
      );

      if (linkageAnnotation) {
        const enable = linkageAnnotation.mods.find(
          (m) => m.name === "enable",
        )?.value;

        return enable;
      }
    }
  }
}

/**
 * Reads the value of an argument of the `__ctrlFlow` annotation, as written,
 * directly from raw
 * modelica-json annotation arrays, without creating Modification instances:
 * modification unpacking resolves names through typeStore and may trigger
 * file loads, which must not happen before an element knows whether it is a
 * dead end — `__ctrlFlow(enable=false)` is a hard parse skip and nothing may
 * be looked up or loaded from that declaration site (#601).
 *
 * Several raw locations may hold the annotation depending on the element
 * kind (component-clause description vs. element-level description next to a
 * constraining clause), so any number of candidate arrays can be passed.
 */
export function getRawCtrlFlowValue(
  argument: string,
  ...annotations: Array<Array<any> | undefined>
): string | undefined {
  for (const annotation of annotations) {
    for (const entry of annotation ?? []) {
      const mod =
        entry?.element_modification_or_replaceable?.element_modification ??
        entry;
      if (mod?.name !== "__ctrlFlow") {
        continue;
      }
      for (const nested of mod.modification?.class_modification ?? []) {
        const nestedMod =
          nested?.element_modification_or_replaceable?.element_modification ??
          nested;
        const value = nestedMod?.modification?.expression?.simple_expression;
        if (nestedMod?.name === argument && value !== undefined) {
          return value;
        }
      }
    }
  }
  return undefined;
}

/**
 * Class prefixes of a class definition without `partial`, as written in a
 * redeclaration: `redeclare <kindOfClass> S = P.C` (MLS 4.7, appendix A)
 */
function getKindOfClass(definition: any): string {
  const classPrefixes: string =
    definition.class_definition?.class_prefixes ?? definition.class_prefixes;
  return classPrefixes
    .replace(/\bpartial\b/, "")
    .trim()
    .replace(/\s+/g, " ");
}

export class ShortClass extends Element {
  mods?: Modification[];
  /** See TemplateInput.constrainingModifiers */
  constraintMods?: Modification[];
  /** Array dimensions of the aliased type, as `type V = Real[3]` */
  arraySubscripts: mj.ArraySubscript[] = [];
  value?: string; // undefined for short class definitions (no binding)
  constructor(
    definition: any,
    basePath: string,
    public elementType: ElementType,
  ) {
    super();
    this.kindOfClass = getKindOfClass(definition);
    const specifier = (definition.class_definition ?? definition)
      .class_specifier.short_class_specifier;
    this.name = specifier.identifier;
    this.modelicaPath = `${basePath}.${this.name}`;
    // Register before resolving the aliased type (like LongClass does) so
    // that a redundant re-construction punches out here instead of
    // re-running a full lookup candidate sweep (#600).
    const registered = this.registerPath(this.modelicaPath);
    if (!registered) {
      return; // PUNCH-OUT!
    }
    // From MLS: the description of a short class definition belongs to the
    // short class specifier (specifier.value.description); with a
    // constraining clause it sits at the element level instead
    // (definition.description, handled by initializeReplaceable for
    // everything but the description string and dead end detection below).
    this.description =
      definition.description?.description_string ??
      specifier.value?.description?.description_string;
    this.replaceable = definition.replaceable;
    this.arraySubscripts = specifier.value?.array_subscripts ?? [];
    // Hard parse skip (#601): the dead end is detected from the raw
    // annotation (whichever location holds it) before any type resolution,
    // and the aliased class is then deliberately neither resolved nor
    // loaded — this.type keeps the raw (unresolved) alias target and no
    // modification is unpacked.
    this.deadEnd =
      getRawCtrlFlowValue(
        "enable",
        definition.description?.annotation,
        specifier.value?.description?.annotation,
      ) === "false";
    if (this.deadEnd) {
      this.type = specifier.value?.name;
      return; // PUNCH-OUT!
    }
    // For short class definitions:
    // - modelicaPath: the short class name (e.g., Parent.Medium)
    // - type: the aliased type (e.g., SomeMedium)
    // - value: undefined (no binding for class definitions)
    const specifierType = typeStore.get(specifier.value?.name, basePath);
    this.type = specifierType?.modelicaPath || specifier.value?.name;
    // Parse the description annotation regardless of the alias kind:
    // historically only initializeReplaceable parsed it, and only with a
    // constraining clause, silently dropping e.g. Dialog(group/tab) or
    // choices on the other variants (#601). Choice references that cannot
    // be resolved (e.g. the media selectors of upstream Buildings.Fluid,
    // whose targets have no modelica-json output) punch out during
    // modification unpacking instead of failing the parse.
    this.annotation = createAnnotationModifications(
      definition.description ?? specifier.value?.description,
      basePath,
      this.type,
    );

    // Capture element-level mods before initializeReplaceable resets this.mods.
    // For non-replaceable short classes these are set directly; for replaceable
    // ones they are merged after constraining-clause mods (element mods win per
    // Modelica spec §7.3.2).
    const elementMods: Modification[] = specifier.value?.class_modification
      ? getModificationList(specifier.value, this.modelicaPath, this.type)
      : [];

    if (this.replaceable) {
      initializeReplaceable(this, definition, basePath);
      if (elementMods.length) {
        this.mods = [...(this.mods || []), ...elementMods];
      }
    } else {
      this.mods = elementMods.length ? elementMods : this.mods;
    }
    setUIInfo(this);
  }

  getChildElements(): Element[] {
    // Hard parse skip (#601): this lazy load is what would defeat the
    // constructor skip on first traversal.
    if (this.deadEnd) {
      return [];
    }
    // Retrieve the child elements from the aliased type (stored in this.type)
    const typeSpecifier = typeStore.get(this.type) as LongClass;

    return typeSpecifier == null ? [] : typeSpecifier.getChildElements();
  }

  getInputs(inputs: { [key: string]: TemplateInput } = {}, recursive = true) {
    // Hard parse skip (#601): the aliased type must not be resolved or
    // loaded from a dead-ended alias, which therefore yields no inputs.
    if (this.deadEnd) {
      return inputs;
    }
    // Retrieve the inputs from the aliased type (stored in this.type)
    const typeSpecifier = typeStore.get(this.type) as LongClass;

    if (typeSpecifier == null) {
      return inputs;
    }
    // A group with no elementList is ignored
    if (
      this.modelicaPath in inputs ||
      typeSpecifier.getChildElements().length === 0
    ) {
      return inputs;
    }
    if (this.replaceable) {
      inputs = getReplaceableInputs(inputs, recursive, this);
      return inputs;
    }
    return typeSpecifier.getInputs();
  }
}

export class LongClass extends Element {
  elementList: Element[] | undefined = [];
  entryPoint = false;
  extendsInfo: Array<{
    element: LongClass | undefined;
    mods: Modification[] | undefined;
    deadEnd: boolean;
    // Base class name as written (raw for dead ends, resolved otherwise):
    // `element` is undefined for a dead-ended extends clause, so this is the
    // only record of which class was skipped (#601 diagnostic).
    type: string;
  }> = [];
  // getChildElements() is a pure function of elementList/extendsInfo, both of
  // which are only ever populated once, in the constructor. It is called
  // repeatedly (directly and via getInputs()) during traversal, so cache its
  // result rather than recomputing the inheritance walk every time.
  private _childElementsCache: Element[] | undefined;

  get mods(): Modification[] | undefined {
    const all = this.extendsInfo.flatMap((e) => e.mods ?? []);
    return all.length > 0 ? all : undefined;
  }

  get extendElement(): LongClass | undefined {
    const first = this.extendsInfo[0];
    if (!first) {
      return undefined;
    }
    // A dead-ended base class is never loaded from here (#601), but when it
    // has already been parsed through a live route, lexical name resolution
    // (Store._get inheritance walk, schedule type chains) may still traverse
    // it: __ctrlFlow(enable=false) prunes the UI tree, not Modelica lookup
    // semantics. The lookup is store-only, so it can never trigger a load.
    return (
      first.element ??
      (first.deadEnd
        ? (typeStore.get(first.type, this.modelicaPath, false) as
            | LongClass
            | undefined)
        : undefined)
    );
  }

  constructor(
    definition: any,
    basePath: string,
    public elementType: ElementType,
  ) {
    super();
    this.kindOfClass = getKindOfClass(definition);
    const specifier = (definition.class_definition ?? definition)
      .class_specifier.long_class_specifier;
    this.name = specifier.identifier;

    this.modelicaPath = basePath ? [basePath, this.name].join(".") : this.name;
    this.type = this.modelicaPath;
    const registered = this.registerPath(this.modelicaPath, this.type);

    if (!registered) {
      return; // PUNCH-OUT!
    }

    this.description = specifier.description_string;
    // Set before the elements are constructed: a template declared in this
    // class looks up its system type in it (Template._extractSystemTypes)
    this.entryPoint = [...TEMPLATE_LIST, ...PACKAGE_LIST].includes(
      this.modelicaPath,
    );

    const processSection = (list: any[], isProtected: boolean): Element[] =>
      (list ?? [])
        .map((e: any) => {
          const element = _constructElement(e, this.modelicaPath);
          if (element?.elementType === "extends_clause") {
            const extendParam = element as Extend;
            this.extendsInfo.push({
              // Hard parse skip (#601): a dead-ended base class is not
              // resolved or loaded — it contributes no ancestors and no
              // elements to this class.
              element: extendParam.deadEnd
                ? undefined
                : (typeStore.get(extendParam.type) as LongClass | undefined),
              mods: extendParam.mods,
              deadEnd: extendParam.deadEnd,
              type: extendParam.type,
            });
          }
          if (element && isProtected) {
            element.isProtected = true;
          }
          return element;
        })
        .filter((e): e is Element => e !== undefined)
        .filter((e) => e.elementType !== "extends_clause");

    const rootPackage = getRootPackage();
    this.elementList = [
      // Treat `element_list` as a synthetic public section
      { public_element_list: specifier.composition?.element_list ?? [], protected_element_list: [] },
      ...(specifier.composition?.element_sections ?? []),
    ].flatMap((section: any) => [
      ...processSection(section.public_element_list, false),
      // Only parse protected sections within the project root package — too costly to do across all classes.
      // (The case with !rootPackage is for testing.)
      ...(!rootPackage || this.modelicaPath.startsWith(rootPackage)
        ? processSection(section.protected_element_list, true)
        : []),
    ]);

    this.annotation = specifier.composition?.annotation?.map(
      (m: mj.Mod | mj.WrappedMod) => createModification({ definition: m }),
    );
    this.deadEnd = this.getLinkageKeywordValue() === false;

    if (TEMPLATE_LIST.includes(this.modelicaPath)) {
      new Template(this);
    }
  }

  /**@
   * Returns the list of elements with all inherited elements flattened
   * (dead-ended base classes are unresolved and contribute nothing, #601)
   */
  getChildElements(): Element[] {
    if (this._childElementsCache) {
      return this._childElementsCache;
    }

    const elements = this.elementList || [];

    const inheritedElements = this.extendsInfo.flatMap(({ element }) =>
      element === undefined ? [] : element.getChildElements(),
    );

    const result = [...elements, ...inheritedElements].filter(
      (el) => Object.keys(el.getInputs({}, false)).length > 0,
    );
    this._childElementsCache = result;
    return result;
  }

  getInputs(inputs: { [key: string]: TemplateInput } = {}, recursive = true) {
    // A group with no elementList is ignored
    if (this.modelicaPath in inputs || this.getChildElements().length === 0) {
      return inputs;
    }

    // DO only assign child element paths from this.getChildElements
    // DO load from the full elementList
    // make sure all options are added to the bag of inputs
    this.getChildElements().forEach((el) => el.getInputs(inputs));

    // get filtered child list
    // Dead-ended members stay referenced (as disabled, childless entries):
    // their Dialog group/tab anchors the ordering of the parameter dialog
    // even though they are not displayed (#601).
    const children = this.getChildElements()
      .filter((el) => !(el.modelicaPath in MLS_PREDEFINED_TYPES))
      .map((el) => el.modelicaPath);

    // make sure all child elements (extend + other elements) get
    // template inputs added
    this.extendsInfo.forEach(({ element }) => element?.getInputs(inputs));
    this.elementList?.map((e) => e.getInputs(inputs));

    inputs[this.modelicaPath] = {
      modelicaPath: this.modelicaPath,
      type: this.type,
      name: this.description,
      visible: false,
      inputs: children,
      elementType: this.elementType,
      modifiers: this.mods,
      replaceable: this.replaceable,
      ...(this.kindOfClass && { kindOfClass: this.kindOfClass }),
    };

    return inputs;
  }
}

/**
 * Creates annotation modifications from a description block
 */
function createAnnotationModifications(
  descriptionBlock:
    | {
        annotation?: Array<mj.Mod | mj.WrappedMod>;
      }
    | undefined,
  basePath: string,
  baseType: string,
): Modification[] {
  if (!descriptionBlock?.annotation) {
    return [];
  }

  return descriptionBlock.annotation
    .map((mod: mj.Mod | mj.WrappedMod) =>
      createModification({
        definition: mod,
        basePath,
        baseType,
      }),
    )
    .filter((m) => m !== undefined) as Modification[];
}

/**
 * Annotation parsing for dead-ended elements (#601): Dialog group/tab must
 * still be extracted — even a disabled, childless entry anchors the ordering
 * of the parameter dialog — but nothing may resolve into the skipped scope.
 * The (unresolved) type is therefore not passed as baseType, and `choices`
 * entries — whose unpacking loads the choice classes — are dropped.
 */
function createDeadEndAnnotations(
  descriptionBlock:
    | {
        annotation?: Array<mj.Mod | mj.WrappedMod>;
      }
    | undefined,
  basePath: string,
): Modification[] {
  if (!descriptionBlock?.annotation) {
    return [];
  }
  return createAnnotationModifications(
    {
      annotation: descriptionBlock.annotation.filter((entry: any) => {
        const name = (
          entry?.element_modification_or_replaceable?.element_modification ??
          entry
        )?.name;
        return name !== "choices";
      }),
    },
    basePath,
    "",
  );
}

/**
 * Sets tab and group if found
 * Sets a couple params that determine if an input should be visible
 */
function setUIInfo(instance: Element): void {
  const dialog = instance.annotation.find((m) => m.name === "Dialog");

  const instanceType = typeStore.find(instance.type) as Element;
  const isInputGroupType = isInputGroup(instanceType?.elementType);
  const hasChoices =
    instance.annotation.find((m) => m.name === "choices") !== undefined;
  // for composite types (input groups), don't enable if:
  // - no dialog annotation and
  // - not replaceable or replaceable w/o choices annotation (the latter is specific to ctrl-flow)
  // for all other types enable by default
  const isDisabledGroup =
    isInputGroupType &&
    (!instance.replaceable || (instance.replaceable && !hasChoices));
  if (dialog) {
    const group = dialog.mods.find((m) => m.name === "group")?.value;
    const tab = dialog.mods.find((m) => m.name === "tab")?.value;
    const enable = dialog.mods.find((m) => m.name === "enable")?.value;

    instance.group = group ? JSON.parse(group): "";
    instance.tab = tab ? JSON.parse(tab) : "";
    instance.enable = enable ?? (isDisabledGroup ? undefined : true);
  } else {
    instance.enable = isDisabledGroup ? undefined : true;
  }
}

function setInputVisible(
  inputType: TemplateInput | undefined,
  instance: Element,
): boolean {
  const dialog = instance.annotation.find((m) => m.name === "Dialog");
  let connectorSizing = dialog?.mods.find(
    (m) => m.name === "connectorSizing",
  )?.value;
  connectorSizing = connectorSizing ?? false;

  let isVisible = !(
    instance.outer ||
    instance.final ||
    instance.isProtected ||
    connectorSizing === true
  );

  const isPredefinedType = MLS_PREDEFINED_TYPES.includes(instance.type);

  return isVisible && (isPredefinedType || inputType?.visible === true);
}

export class Component extends Element implements Replaceable {
  mod?: Modification | null;
  type = ""; // modelica path
  value: any; // assigned value (as Expression) if there's a binding (=), otherwise undefined
  description = "";
  connectorSizing = false;
  /** True if value is a binding to a record type component */
  recordBinding?: boolean;
  // Optional properties for replaceable elements
  choices?: string[];
  choiceMods?: { [key: string]: Modification[] };
  constraint?: Element;
  /** See TemplateInput.constrainingModifiers */
  constraintMods?: Modification[];
  mods?: Modification[];
  /** True for a component declared with the prefix `constant` */
  isConstant = false;
  /** True for a redeclaration as an element (MLS 7.3) */
  isRedeclare = false;
  /** Array dimensions. The ones of the component come first: `Real[4] x[2]`
   * is the same as `Real x[2, 4]` (MLS 7.3). */
  arraySubscripts: mj.ArraySubscript[] = [];
  /** Value of the instance annotation `__ctrlFlow(routing=...)`, as written
   * (docs/schedules.md, "Configuration record") */
  routing?: string;

  constructor(
    definition: mj.Element,
    basePath: string,
    public elementType: ElementType,
  ) {
    super();
    const componentClause = definition.component_clause;
    const declarationBlock = componentClause.component_list.find(
      (c: any) => "declaration" in c,
    )?.declaration as mj.DeclarationBlock;
    this.name = declarationBlock.identifier;
    this.modelicaPath = `${basePath}.${this.name}`;
    // Register before resolving the declared type (like LongClass does) so
    // that a redundant re-construction punches out here instead of
    // re-running a full lookup candidate sweep (#600).
    const registered = this.registerPath(this.modelicaPath);
    if (!registered) {
      return; // PUNCH-OUT!
    }
    this.final = definition.final ? definition.final : this.final;
    this.inner = definition.inner;
    this.outer = definition.outer;
    this.replaceable = definition.replaceable;
    this.isConstant = !!componentClause.type_prefix
      ?.split(" ")
      .includes("constant");
    this.isRedeclare = !!definition.redeclare;
    this.arraySubscripts = [
      ...(declarationBlock.array_subscripts ?? []),
      ...(componentClause.array_subscripts ?? []),
    ];

    // From MLS: description of non-replaceable components is within
    // component-clause; with a constraining clause it sits at the element
    // level instead (definition.description, handled by initializeReplaceable
    // for everything but the dead end detection below).
    const descriptionBlock = componentClause.component_list.find(
      (c: any) => "description" in c,
    )?.description;
    this.description =
      descriptionBlock?.description_string ||
      definition.description?.description_string ||
      "";

    this.routing = getRawCtrlFlowValue(
      "routing",
      descriptionBlock?.annotation,
      definition.description?.annotation,
    );

    // Hard parse skip (#601): the dead end is detected from the raw
    // annotation (whichever location holds it) before any type resolution.
    // A dead-ended component keeps the raw (unresolved) type specifier and
    // nothing is unpacked from its declaration — no declared type lookup, no
    // binding modification, no constraining clause — since every one of
    // those resolves names and could load the very files the annotation
    // asks to keep out.
    this.deadEnd =
      getRawCtrlFlowValue(
        "enable",
        descriptionBlock?.annotation,
        definition.description?.annotation,
      ) === "false";
    if (this.deadEnd) {
      this.type = componentClause.type_specifier;
      // Even a disabled, childless entry anchors Dialog group/tab ordering
      // in the parameter dialog: parse the annotation — minus anything that
      // could resolve into the skipped scope — and derive the UI info.
      this.annotation = createDeadEndAnnotations(
        descriptionBlock ?? definition.description,
        basePath,
      );
      setUIInfo(this);
      return; // PUNCH-OUT!
    }

    const typeElement = typeStore.get(componentClause.type_specifier, basePath);
    this.type = typeElement?.modelicaPath || componentClause.type_specifier; // might be a predefined type from MLS

    this.mod = declarationBlock.modification
      ? createModification({
          definition: declarationBlock,
          basePath: basePath,
          baseType: this.type,
          name: this.name,
        })
      : null;
    if (this.mod && !this.mod.empty) {
      this.value = this.mod.value;
      if (this.mod.recordBinding) {
        this.recordBinding = true;
      }
    }

    this.annotation = createAnnotationModifications(
      descriptionBlock,
      basePath,
      this.type,
    );

    if (this.replaceable) {
      // The following may modify descriptionBlock and this.annotation
      initializeReplaceable(this, definition, basePath);
      // Merge element-level modifiers AFTER constraining-clause mods so they
      // take precedence per Modelica spec §7.3.2 (constraining-clause modifiers
      // apply across redeclarations but are overridden by element modifiers).
      if (this.mod?.mods?.length) {
        this.mods = [...(this.mods || []), ...this.mod.mods];
      }
    }

    setUIInfo(this);
  }

  getInputs(inputs: { [key: string]: TemplateInput } = {}, recursive = true) {
    // A dead-ended replaceable takes the plain path below: choices must not
    // be offered (let alone resolved) for a subtree that is not parsed.
    if (this.replaceable && !this.deadEnd) {
      inputs = getReplaceableInputs(inputs, recursive, this);
      return inputs;
    }
    if (this.modelicaPath in inputs) {
      return inputs;
    }
    // Hard parse skip (#601): a dead-ended component still yields its own
    // (disabled, childless) entry, but its type must not be resolved or
    // loaded — this lazy load is what would defeat the constructor skip on
    // first traversal.
    const typeInstance = this.deadEnd ? null : typeStore.get(this.type) || null;
    const typeInputs = typeInstance ? typeInstance.getInputs({}, false) : {};
    const visible = setInputVisible(typeInputs[this.type], this);
    // Dialog(enable=false) must not sever child inputs: hiding the disabled
    // subtree is handled client-side from `enable` (#599). Only a dead end
    // (__ctrlFlow(enable=false)) cuts the reference list.
    let childInputs = this.deadEnd ? [] : typeInputs[this.type]?.inputs || [];

    // If a choices annotation is present at the declaration level, restrict
    // childInputs to the specified choices (e.g. a subset of enum values).
    const choicesAnnotation = this.annotation.find((m) => m.name === "choices");
    if (choicesAnnotation && childInputs.length > 0) {
      const specifiedChoices = choicesAnnotation.mods
        .filter((c) => c.value)
        .map((c) => c.value as string)
        .filter(Boolean);
      if (specifiedChoices.length > 0) {
        childInputs = childInputs.filter((c) => specifiedChoices.includes(c));
      }
    }

    inputs[this.modelicaPath] = {
      modelicaPath: this.modelicaPath,
      type: this.type,
      value: this.value,
      name: this.description,
      group: this.group,
      tab: this.tab,
      visible: visible,
      enable: this.deadEnd ? false : this.enable,
      inputs: childInputs,
      modifiers: this.mod ? [this.mod as Modification] : [],
      elementType: this.elementType,
      replaceable: this.replaceable,
      recordBinding: this.recordBinding,
    };

    if (recursive) {
      if (typeInstance) {
        inputs = typeInstance.getInputs(inputs);
      }
    }

    return inputs;
  }
}

export class Enumeration extends Element {
  // Should extend ShortCLass
  enumList: {
    modelicaPath: string;
    identifier: string;
    description: string;
  }[] = [];
  description: string = "";

  constructor(
    definition: any,
    basePath: string,
    public elementType: ElementType,
  ) {
    super();
    this.kindOfClass = getKindOfClass(definition);
    const specifier = (definition.class_definition ?? definition)
      .class_specifier.short_class_specifier;
    this.name = specifier.identifier;
    this.modelicaPath = `${basePath}.${this.name}`;
    this.type = this.modelicaPath;
    this.description = specifier.value.description.description_string;
    this.replaceable = definition.replaceable;
    const registered = this.registerPath(this.modelicaPath, this.type);
    if (!registered) {
      return; // PUNCH-OUT!
    }

    specifier.value.enum_list.map(
      (e: {
        identifier: string;
        description: { description_string: string };
      }) => {
        const modelicaPath = `${this.modelicaPath}.${e.identifier}`;
        const identifier = e.identifier;
        const description = e.description.description_string;
        this.enumList.push({ modelicaPath, identifier, description });
      },
    );
  }

  getInputs(inputs: { [key: string]: TemplateInput } = {}, recursive = true) {
    if (this.modelicaPath in inputs) {
      return inputs;
    }

    inputs[this.modelicaPath] = {
      modelicaPath: this.modelicaPath,
      name: this.description,
      type: this.type,
      value: this.modelicaPath,
      visible: true,
      inputs: this.enumList.map((e) => e.modelicaPath),
      elementType: this.elementType,
      replaceable: this.replaceable,
      ...(this.kindOfClass && { kindOfClass: this.kindOfClass }),
    };

    // outputs a parent input, then an input for each enum type
    this.enumList.map(
      (e) =>
        (inputs[e.modelicaPath] = {
          modelicaPath: e.modelicaPath,
          name: e.description,
          type: this.type,
          value: e.modelicaPath,
          visible: false,
          elementType: this.elementType,
          replaceable: false,
        }),
    );

    return inputs;
  }
}

// Inherited properties by type with modifications
export class Extend extends Element {
  mods: Modification[] = [];
  type: string = "";
  annotation: Modification[] = [];

  constructor(
    definition: any,
    basePath: string,
    public elementType: ElementType,
  ) {
    super();
    this.name = EXTEND_NAME; // arbitrary name. Important that this will not collide with other param names
    this.modelicaPath = `${basePath}.${this.name}`;

    // Hard parse skip (#601): the dead end is detected from the raw
    // annotation before any type resolution, and a dead-ended base class is
    // then deliberately neither resolved nor loaded — this.type keeps the
    // raw (unresolved) base class name and its modifiers are not unpacked.
    this.deadEnd =
      getRawCtrlFlowValue("enable", definition.extends_clause?.annotation) ===
      "false";
    if (this.deadEnd) {
      this.type = definition.extends_clause.name;
      return; // PUNCH-OUT!
    }

    const typeElement = typeStore.get(definition.extends_clause.name, basePath);
    this.type = typeElement?.modelicaPath || definition.extends_clause.name;

    const annotations = definition.extends_clause?.annotation;

    if (annotations) {
      this.annotation = definition.extends_clause?.annotation
        .map((mod: mj.Mod | mj.WrappedMod) =>
          createModification({
            definition: mod,
            basePath: basePath,
            baseType: this.type,
          }),
        )
        .filter((m: any) => m !== undefined) as Modification[];
    }

    // Force-load the referenced type into the store. Unlike other element types,
    // Extend does not register itself: every extends clause in the same parent
    // shares the same __extend path, so store registration would cause false-positive
    // duplicate detection for the second+ extends clause.
    typeStore.get(this.type);

    if (definition.extends_clause.class_modification) {
      this.mods = getModificationList(
        definition.extends_clause,
        basePath,
        this.type,
      );
    }
  }

  getInputs(inputs: { [key: string]: TemplateInput } = {}, recursive = true) {
    // Hard parse skip (#601): a dead-ended base class stays unloaded
    if (this.deadEnd || this.modelicaPath in inputs) {
      return inputs;
    }

    const typeInstance = typeStore.get(this.type);

    return typeInstance ? typeInstance.getInputs(inputs, recursive) : inputs;
  }
}

export class Import extends Element {
  value: string;

  constructor(
    definition: any,
    basePath: string,
    public elementType: ElementType,
  ) {
    super();
    const importClause = definition.import_clause as mj.ImportClause; // arbitrary name. Important that this will not collide with other param names
    this.name = importClause.identifier;
    this.value = importClause.name; // path to imported type
    this.modelicaPath = `${basePath}.${this.name}`;
    const registered = this.registerPath(this.modelicaPath);
    if (!registered) {
      return; // PUNCH-OUT!
    }
  }

  /**
   * 'Extend' statements do not generate a unique TemplateInput as they are inherited
   * by the LongClass that uses them. So this function is a noop
   */
  getInputs(inputs: { [key: string]: TemplateInput } = {}, recursive = true) {
    return inputs;
  }
}

/**
 * Given a list of elements, discovers and returns the formatted type
 *
 * @param definition - Object from stored_class_definitions array or from element_list array
 * @param basePath - Class name from 'within' clause if parsing a class, or class name if parsing an element
 * @returns An Element instance or undefined if element type cannot be determined
 */
function _constructElement(
  definition: any,
  basePath: string,
): Element | undefined {
  const extend = "extends_clause";
  const component = "component_clause";
  const importClause = "import_clause";

  // From https://specification.modelica.org/maint/3.6/introduction1.html#some-definitions
  // an element can be either a class (or short class) definition
  // of the kind 'type', 'model', 'package', 'block', 'record', etc. or
  // an extends_clause, or
  // a component_clause (basically a variable or an instance of a class)
  let elementType: ElementType | undefined;

  const classPrefixes =
    definition.class_definition?.class_prefixes ?? definition.class_prefixes;
  if (classPrefixes != null) {
    // Class (or short class) definition
    elementType = classPrefixes
      .replace("partial ", "")
      .replace("expandable ", "");
  } else if (extend in definition) {
    elementType = extend;
  } else if (component in definition) {
    elementType = component;
  } else if (importClause in definition) {
    elementType = importClause;
  } else {
    // Undefined element type: PUNCH-OUT!
    return;
  }

  let element: Element | undefined;

  switch (elementType) {
    case "type": {
      // May only be predefined types, enumerations, array of type, or classes extending from type.
      // Route to Enumeration only if the short class specifier has an enum_list;
      // otherwise it's a type alias (e.g. MassFlowRate = Real(...)) and goes to ShortClass.
      const typeSpecifier =
        (definition.class_definition ?? definition).class_specifier
          .short_class_specifier;
      if (typeSpecifier?.value?.enum_list) {
        element = new Enumeration(definition, basePath, elementType);
      } else {
        element = new ShortClass(definition, basePath, elementType);
      }
      break;
    }
    case "class":
    case "connector":
    case "model":
    case "block":
    case "record":
    case "package":
      const classSpecifier =
        definition.class_specifier ?? // object from stored_class_definitions array
        definition.class_definition.class_specifier; // object from element_list array
      if (classSpecifier.hasOwnProperty("long_class_specifier")) {
        element = new LongClass(definition, basePath, elementType);
      } else if (classSpecifier.hasOwnProperty("short_class_specifier")) {
        // Suffix "-short" is added to identify short class definitions that are ***not*** type definitions.
        element = new ShortClass(definition, basePath, `${elementType}-short`);
      }
      break;
    case extend:
      element = new Extend(definition, basePath, elementType);
      break;
    case component:
      element = new Component(definition, basePath, elementType);
      break;
    case importClause:
      element = new Import(definition, basePath, elementType);
      break;
  }

  const result = element?.duplicate
    ? typeStore.get(element?.modelicaPath)
    : element;

  return result;
}

//
export class File {
  public package = ""; // only important part of a file
  public elementList: Element[] = [];
  constructor(obj: any, className: string) {
    this.package = obj.within;
    const splitFilePath = splitName(className);
    if (this.package) {
      // FIXME: The assumption below is not consistent with MLS.
      // A one-to-one relationship between class names and file paths cannot be generically assumed.
      // See https://github.com/lbl-srg/ctrl-flow-dev/issues/413
      //
      // Check that each portion of the within path matches the file path
      // a mismatch means an incorrectly typed or structured package
      // Folder and file should always line up, e.g.
      // TestPackage/Interface/stuff.mo should have a within path of 'TestPackage.Interface'
      splitName(this.package).forEach((value, index) => {
        if (index < splitFilePath.length && value !== splitFilePath[index]) {
          throw new Error(
            "Malformed Modelica Package or Incorrect type assigned",
          );
        }
      });
    }

    obj.stored_class_definitions.map((cd: any) => {
      const element = _constructElement(cd, this.package);
      if (element) {
        this.elementList.push(element);
      }
    });
  }
}

// Fully constructed Files keyed by their loaded json object: `loader` returns
// require-cached objects, so any two class names resolving to the same file
// on disk share one key. This bounds construction to at most once per real
// file, whatever candidate names the lookup throws at it (#600).
// While a File is still under construction it is deliberately NOT in this
// map: a re-entrant same-file construction stays shallow (every element
// punches out on its already-registered path) and terminates immediately.
const constructedFiles = new Map<Object, File>();

// Class names for which a File construction is currently active, i.e. the
// live getFile call stack.
const activeFileConstructions: string[] = [];

const constructFile = (jsonData: any, className: string): File => {
  const constructed = constructedFiles.get(jsonData);
  if (constructed) {
    return constructed;
  }
  activeFileConstructions.push(className);
  try {
    const file = new File(jsonData, className);
    constructedFiles.set(jsonData, file);
    return file;
  } finally {
    activeFileConstructions.pop();
  }
};

/**
 * Extracts the given file into the type store
 * @param className - The full class name of the file to load (e.g. "Buildings.Templates.File")
 */
export const getFile = (className: string) => {
  // Re-entrancy guard: an element registers its path before resolving its
  // type, so a same-name construction nested below an active one punches out
  // shallowly and triggers no further lookups. A third same-name activation
  // therefore means the punch-out protection regressed into the unbounded
  // getFile <-> typeStore.get recursion of #600 — fail fast with the active
  // construction stack instead of overflowing the call stack.
  if (activeFileConstructions.filter((c) => c === className).length >= 2) {
    throw new Error(
      `Unbounded file lookup recursion detected on '${className}'. ` +
        `Active construction stack: ${activeFileConstructions.join(" -> ")}`,
    );
  }
  const jsonData = loader(className);
  if (jsonData) {
    return constructFile(jsonData, className);
  }
};

/**
 * Searches a package for templates, then loads the file
 * creating template instances.
 * @param packageName - The full class name of the package to load (e.g. "Library.Package.SubPackage")
 */
export const loadPackage = (packageName: string) => {
  const entryPoints = findPackageEntryPoints(packageName);
  entryPoints?.map(({ json, className }) => constructFile(json, className));

  // Attempt to load project settings from a pre-defined path
  const projectPath = "Buildings.Templates.Data.AllSystems";
  getFile(projectPath);
};
