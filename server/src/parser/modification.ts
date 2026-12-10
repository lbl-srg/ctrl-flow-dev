import {
  typeStore,
  isInputGroup,
  LongClass,
  Element,
  getRawCtrlFlowValue,
} from "./parser";
import { Literal } from "./expression";
import * as mj from "./mj-types";
import { lastIdent } from "./names";

/**
 * Modifications are places where there is an assignment, e.g.
 * 'my_param=5'. Modifications can also contain groups of modifications, e.g.
 * ```
 * MyClass myClassInstance(
 *  myclassParam=true,
 *  anotherMyClassParam=5
 * )
 * ```
 * The above becomes three modifiers, one for 'myClassInstance', and two for
 * the key/value assigned parameters
 *
 * Modifications are used in all places where there are assignments, so this includes
 * annotations that contain purely UI related data, or with the 'graphic' tag that
 * contains SVG data.
 *
 * Parameter modifications are kept in a store using a modelica path. All other
 * modifications (annotation, graphic) are not put in the store.
 *
 * TODO: remove the modification store it is not used
 */

import { Expression, getExpression } from "./expression";

const modStore: Map<string, Modification> = new Map();

/**
 * Helper to check if an element is a record class definition.
 * Returns true if the element's elementType is "record" or "record-short".
 */
function isRecord(element: Element | undefined): boolean {
  if (!element) {
    return false;
  }
  return (
    element.elementType === "record" || element.elementType === "record-short"
  );
}

/**
 * Helper to check if an element's type is a record.
 * Returns true if the element's type resolves to a record class.
 */
function isRecordType(element: Element | undefined): boolean {
  if (!element) {
    return false;
  }

  // Get the type of the element and look it up in the store
  const typeElement = typeStore.get(element.type, "", false);
  return isRecord(typeElement);
}

interface ModificationBasics {
  basePath?: string;
  baseType?: string;
  name?: string;
  value?: any;
  definition?: any;
  type?: string;
  final?: boolean;
  /** Set to true when this modification is a binding to a record type component */
  isRecordBinding?: boolean;
}

interface ModificationWithDefinition extends ModificationBasics {
  definition: mj.WrappedMod | mj.Mod | mj.DeclarationBlock | mj.RedeclareMod;
  value?: never;
  extends_clause?: any;
  constraining_clause?: any;
}

interface ModificationWithValue extends ModificationBasics {
  definition?: never;
  value: any;
  name: string;
}

type ModificationProps = ModificationWithDefinition | ModificationWithValue;

/**
 * Factory method that can create a Modification from two approaches:
 *
 * 1. Either a definition blob of JSON
 * 2. name and value are explicitly provided
 *
 * @param props: ModificationProps
 * @returns Modification
 */
export function createModification(
  props: ModificationProps,
): Modification | undefined {
  const mods: Modification[] = [];
  const { definition, value, basePath = "", name } = props;

  if (definition) {
    if ("element_redeclaration" in definition) {
      return unpackRedeclaration(props);
    }

    return unpackModblock(props);
  }

  return new Modification(basePath, name, value, mods);
}

/**
 * Redeclaration Mods need to be unpacked slightly differently:
 *
 * 1. The JSON structure needs to be unpacked to get to the mod definition
 * 2. The redeclared type is stored under 'redeclare' property (for both component and class redeclarations)
 * 3. The 'value' only contains the binding expression if there's an assignment (=) for components
 *    (class redeclarations never have a binding value)
 *
 * Examples:
 * - `redeclare NewType myParam` -> redeclare="NewType", value=undefined
 * - `redeclare NewType myParam = someValue` -> redeclare="NewType", value="someValue"
 * - `redeclare package Medium = NewMedium` -> redeclare="NewMedium", value=undefined
 */
/**
 * A `final` redeclare locks the component to its redeclared type: nothing
 * downstream can touch it again, so any bindings written inline in that same
 * redeclare clause are just as unmodifiable even when they don't repeat the
 * `final` keyword themselves (Buildings authors are inconsistent about this).
 */
function markModsFinal(mods: Modification[]): void {
  mods.forEach((m) => {
    m.final = true;
    if (m.mods.length) {
      markModsFinal(m.mods);
    }
  });
}

/**
 * A `final` redeclare locks down every parameter of the redeclared type, not
 * just the ones bound inline in the redeclare clause: marks the already
 * present child mods final, then synthesizes an unbound `final` Modification
 * for every other own/inherited parameter of `element` so those can't be
 * modified downstream either.
 */
function finalizeAllParams(
  element: Element | undefined,
  childBasePath: string,
  childMods: Modification[],
): void {
  markModsFinal(childMods);

  const boundNames = new Set(childMods.map((m) => m.name));
  const getChildElements = (element as { getChildElements?: () => Element[] })
    ?.getChildElements;
  const allParams =
    typeof getChildElements === "function"
      ? getChildElements.call(element)
      : [];

  allParams.forEach((el) => {
    const paramName = lastIdent(el.modelicaPath);
    if (!boundNames.has(paramName)) {
      childMods.push(
        new Modification(childBasePath, paramName, undefined, [], true),
      );
    }
  });
}

function unpackRedeclaration(props: ModificationProps) {
  let { basePath, definition, baseType } = props;
  let redeclaration = (definition as mj.RedeclareMod).element_redeclaration;

  redeclaration =
    "element_replaceable" in redeclaration
      ? redeclaration.element_replaceable
      : (redeclaration as any); // TODO: type this correctly

  const final = "final" in redeclaration ? redeclaration.final : false;
  if ("component_clause1" in redeclaration) {
    const componentClause1 =
      redeclaration.component_clause1 as mj.ComponentClause1;

    // TODO: remove this caste once 'typeStore.get' throws
    let element: Element | undefined;
    let scope = baseType;

    element = typeStore.get(
      componentClause1.type_specifier, // always relative to basePath
      baseType,
    );

    if (!element) {
      element = typeStore.get(componentClause1.type_specifier, basePath);
      scope = basePath;
    }

    if (element === undefined) {
      console.log(
        `Unable to find mod type: ${basePath}\t${componentClause1.type_specifier}`,
      );
      return;
    }
    const redeclareDefinition =
      componentClause1.component_declaration1.declaration;
    const name = redeclareDefinition.identifier;

    let bindingValue: Expression | Literal | undefined = undefined;
    const childMods: Modification[] = [];
    let isRecordBinding = false;

    if (redeclareDefinition.modification) {
      const mod = redeclareDefinition.modification;
      if ("equal" in mod && (mod as mj.Assignment).equal) {
        // There's a binding (=), extract the value
        bindingValue = getExpression(
          (mod as mj.Assignment).expression,
          basePath,
          baseType,
        );
        isRecordBinding = isRecord(element);
      }
      if ("class_modification" in mod) {
        // There are nested modifications, with or without a binding:
        // [ class-modification ] "=" expression (MLS A.2.5)
        const nestedMods = getModificationList(
          mod as mj.ClassMod,
          [basePath, name].filter((s) => s).join("."),
          element.type,
        );
        childMods.push(...nestedMods);
      }
    }

    if (final) {
      finalizeAllParams(
        element,
        [basePath, name].filter((s) => s).join("."),
        childMods,
      );
    }

    // The redeclared type is stored under 'redeclare' property
    const redeclaredType = element.type;

    const constrainingClause = (redeclaration as any).constraining_clause;
    const componentPath = [basePath, name].filter((s) => s).join(".");

    // create the redeclare modification
    // Use basePath (instance path) for the modifier key, not scope (type path)
    const modification = new Modification(
      basePath,
      name,
      bindingValue, // only set if there's a binding (=)
      childMods,
      final,
      redeclaredType, // the redeclared type path
      isRecordBinding, // Pass down whether this is a record binding
    );
    modification.redeclaration = {
      type: element.modelicaPath,
      arraySubscripts: [
        ...(redeclareDefinition.array_subscripts ?? []),
        ...(componentClause1.array_subscripts ?? []),
      ],
      constraintMods: constrainingClause?.class_modification
        ? getModificationList(
            constrainingClause,
            componentPath,
            typeStore.get(constrainingClause.name, basePath)?.modelicaPath,
          )
        : [],
      routing: getRawCtrlFlowValue(
        "routing",
        componentClause1.component_declaration1.description?.annotation,
      ),
    };
    return modification;
  } else if ("short_class_definition" in redeclaration) {
    // Short class definition redeclaration: `redeclare package Medium = NewMedium`
    // The aliased type (NewMedium) is stored under 'redeclare' property
    // 'value' is undefined (no binding for class redeclarations)
    const shortClassDef =
      redeclaration.short_class_definition as mj.ShortClassDefinition;
    const specifier = shortClassDef.short_class_specifier;
    const name = specifier.identifier;

    // Get the aliased type from the RHS - this goes in 'redeclare'
    const aliasedTypeName = specifier.value?.name;
    const aliasedType = aliasedTypeName
      ? typeStore.get(aliasedTypeName, basePath)
      : undefined;
    const redeclaredType = aliasedType?.modelicaPath || aliasedTypeName || "";

    // Get any nested modifications from class_modification
    let childMods: Modification[] = [];
    if (specifier.value?.class_modification) {
      childMods = getModificationList(
        {
          class_modification: specifier.value.class_modification,
        } as mj.ClassMod,
        [basePath, name].filter((s) => s).join("."),
        redeclaredType,
      );
    }

    if (final) {
      finalizeAllParams(
        aliasedType,
        [basePath, name].filter((s) => s).join("."),
        childMods,
      );
    }

    return new Modification(
      basePath,
      name,
      undefined, // no binding for class redeclarations
      childMods,
      final,
      redeclaredType, // the aliased type goes in redeclare
    );
  }
}

/**
 * Declaration of the component or short class of an argument of a class
 * modification, if it is a (re)declaration
 */
function argumentDeclaration(argument: mj.WrappedMod | mj.RedeclareMod) {
  const replaceable =
    "element_redeclaration" in argument
      ? argument.element_redeclaration.element_replaceable ??
        argument.element_redeclaration
      : argument.element_modification_or_replaceable.element_replaceable;
  return {
    component:
      replaceable?.component_clause1?.component_declaration1.declaration,
    shortClass: replaceable?.short_class_definition?.short_class_specifier,
  };
}

/**
 * Name of the element modified by an argument of a class modification
 */
function argumentName(argument: mj.WrappedMod | mj.RedeclareMod): string {
  const { component, shortClass } = argumentDeclaration(argument);
  return (
    component?.identifier ??
    shortClass?.identifier ??
    (argument as mj.WrappedMod).element_modification_or_replaceable
      .element_modification.name
  );
}

/**
 * True if an argument of a class modification has a class modification
 * itself, as written in the source: `val(typ=…)`, `redeclare X val(typ=…)`
 * or `redeclare package M = N(p=…)`
 */
function hasClassModification(
  argument: mj.WrappedMod | mj.RedeclareMod,
): boolean {
  const { component, shortClass } = argumentDeclaration(argument);
  const modification =
    "element_redeclaration" in argument
      ? component?.modification
      : argument.element_modification_or_replaceable.element_modification
          ?.modification ?? component?.modification;
  return (
    (!!modification && "class_modification" in modification) ||
    !!shortClass?.value?.class_modification
  );
}

/**
 * Unpacks a modification definition, recursively extracting
 * a mod and its child options
 */
function unpackModblock(props: ModificationProps) {
  let mods: Modification[] = [];
  let value: Expression | Literal | undefined;
  let {
    definition,
    basePath = "",
    baseType,
    name,
    final,
    isRecordBinding: propsIsRecordBinding,
  } = props as ModificationWithDefinition;

  let modBlock = definition;
  // let final = false; // TODO: may need to be a nullable bool

  if ("element_modification_or_replaceable" in definition) {
    modBlock =
      definition.element_modification_or_replaceable.element_modification;

    if ("final" in definition.element_modification_or_replaceable) {
      final = definition.element_modification_or_replaceable.final;
    }
  }

  // grab identifier
  if ("name" in modBlock) {
    name = modBlock.name;
  } else if ("identifier" in modBlock) {
    name = modBlock.identifier;
  }

  let element: Element | undefined;
  let scope = baseType;

  // attempt to load from baseType first, then basePath
  if (name && basePath && baseType) {
    element = typeStore.get(name, baseType);
    if (!element) {
      element = typeStore.get(name, basePath);
      scope = basePath;
    } else {
      scope = element.baseType;
      baseType = element.baseType;
    }
  } else if (name && basePath) {
    element = typeStore.get(name, basePath);
    scope = basePath;
  } else if (name && baseType) {
    element = typeStore.get(name, baseType);
    baseType = element?.baseType;
    scope = baseType;
  }

  let mod:
    | mj.WrappedMod
    | mj.RedeclareMod
    | mj.ClassMod
    | mj.Assignment
    | null = null;
  // grab and parse mod
  if ("modification" in modBlock) {
    mod = (modBlock as mj.Mod).modification;
  }

  // Track if this is a record binding (direct assignment to a record type)
  // Use the prop if passed from unpackRedeclaration, otherwise detect from element type
  let recordBinding = false;

  if (mod) {
    if ("equal" in mod) {
      value = getExpression(
        (mod as mj.Assignment).expression,
        basePath,
        baseType,
      );
      // Check if this is a binding to a record type
      // Use propsIsRecordBinding if explicitly set (from redeclare context),
      // otherwise check if the element's type or baseType itself is a record.
      // - For nested modifications like `mod2(localRec=...)`, element is the modified
      //   component (localRec) and we check if its type is a record.
      // - For direct declarations like `Rec localRec = rec`, element may not be found
      //   via the lookup, so we check if baseType (the component's type) is a record.
      if (propsIsRecordBinding !== undefined) {
        recordBinding = propsIsRecordBinding;
      } else if (element) {
        recordBinding = isRecordType(element);
      } else if (baseType) {
        const baseTypeElement = typeStore.get(baseType, "", false);
        recordBinding = isRecord(baseTypeElement);
      }
    } else if (name == "choice") {
      const choiceMod = (mod as mj.ClassMod)
        .class_modification[0] as mj.RedeclareMod;
      if (choiceMod.element_redeclaration) {
        const replaceable = (choiceMod.element_redeclaration
          .element_replaceable ??
          choiceMod.element_redeclaration) as mj.ElementReplaceable;
        const clause =
          "component_clause1" in (replaceable as mj.ElementReplaceable)
            ? replaceable.component_clause1
            : replaceable.short_class_definition;
        const typeSpecifier =
          "component_clause1" in replaceable
            ? (clause as mj.ComponentClause1).type_specifier
            : (clause as mj.ShortClassDefinition).short_class_specifier.value
                ?.name;
        const constrainingClause = replaceable.constraining_clause;
        const replaceableType = typeStore.get(typeSpecifier, basePath);
        if (!replaceableType) {
          // PUNCH-OUT! The choice references a class that cannot be resolved
          // (e.g. the media selectors of upstream Buildings.Fluid: classes
          // aliased by short classes get no modelica-json output). Drop the
          // choice instead of emitting a value-less choice modification that
          // initializeReplaceable would reject as malformed.
          console.log(
            `Unable to find choice type: ${basePath}\t${typeSpecifier}`,
          );
          return;
        }
        value = replaceableType.modelicaPath; // modelicaPath is the replaceable type
        // get selection mods
        const rawModification =
          "component_clause1" in replaceable
            ? (clause as mj.ComponentClause1).component_declaration1.declaration
                ?.modification
            : (clause as mj.ShortClassDefinition).short_class_specifier.value
                ?.class_modification;
        // Component redeclarations carry a ClassMod object while short class
        // redeclarations carry the bare class_modification array — normalize
        // so getModificationList always receives a ClassMod.
        const classModification = (
          Array.isArray(rawModification)
            ? { class_modification: rawModification }
            : rawModification
        ) as mj.ClassMod;
        // Additional modifiers can be attached to choice (a direct binding —
        // redeclare X id = value — carries none)
        if (classModification?.class_modification) {
          // Extract the actual component name from the redeclaration
          // (e.g., "selectable_component" from "redeclare ... selectable_component(...)")
          const componentName =
            "component_clause1" in replaceable
              ? (clause as mj.ComponentClause1).component_declaration1
                  .declaration.identifier
              : (clause as mj.ShortClassDefinition).short_class_specifier
                  .identifier;
          // basePath here includes "choices" (e.g., "TestPackage.Template.TestTemplate.choices")
          // Strip the trailing ".choices" to get the parent class path for the instance path
          const parentPath = basePath.endsWith(".choices")
            ? basePath.slice(0, -".choices".length)
            : basePath;
          // Use instance path (parentPath + componentName), not type path
          const nestedBasePath = [parentPath, componentName]
            .filter((s) => s)
            .join(".");
          // A modification written nested in the choice, as `val(typ=…)` in
          // `coiHea(val(typ=…))`, is rejected rather than dropped: its
          // unpacking is not verified (#416). The final modifications
          // synthesized for a final redeclaration in the choice
          // (finalizeAllParams) are kept.
          const nested =
            classModification.class_modification.find(hasClassModification);
          if (nested) {
            throw new Error(
              `Nested modification of ${argumentName(nested)} in the choice ` +
                `${value} for ${nestedBasePath} is not supported (#416)`,
            );
          }
          mods = getModificationList(classModification, nestedBasePath, value);
        }
      }
    }
    // A modification may have both a class modification and a binding:
    // [ class-modification ] "=" expression (MLS A.2.5)
    if (name !== "choice" && "class_modification" in mod) {
      let typePath = baseType;
      // update base type
      if (name) {
        const modElement = typeStore.get(name, baseType); //
        const modType = modElement?.type;
        typePath = modType ? modType : baseType;
      }
      // Include component name in path for nested modifications
      const nestedBasePath = [basePath, name].filter((s) => s).join(".");
      mods = getModificationList(mod as mj.ClassMod, nestedBasePath, typePath);
    }
  }

  // Use basePath (instance path) for the modifier key, not scope (type path).
  // For example, for `extends Nested(localRec(p=4))` in NestedExtended,
  // the nested modification for 'p' uses basePath "TestRecord.NestedExtended.localRec"
  // to produce the key "TestRecord.NestedExtended.localRec.p",
  // instead of using the type path which would yield "TestRecord.Rec.p"
  // where TestRecord.Rec is the type of localRec
  return new Modification(
    basePath,
    name,
    value,
    mods,
    final,
    undefined,
    recordBinding,
  );
}

export function getModificationList(
  classMod: mj.ClassMod,
  basePath: string,
  baseType = "",
  name = "",
) {
  return classMod.class_modification
    .map((m) => {
      return createModification({
        definition: m as mj.WrappedMod,
        basePath: basePath,
        baseType: baseType,
        name,
      });
    })
    .filter((m) => m !== undefined) as Modification[];
}

/** Declaration of a component redeclared in a modifier (MLS 7.3) */
export interface Redeclaration {
  /** Class of the redeclared component. `Modification.redeclare` is the class
   * it aliases if it is a short class definition. */
  type: string;
  /** See Component.arraySubscripts */
  arraySubscripts: mj.ArraySubscript[];
  /** Modifications of the constraining clause (MLS 7.3.2) */
  constraintMods: Modification[];
  /** See Component.routing */
  routing?: string;
}

/**
 * Some Modifications need to be referenced, some don't. A modification is a key - value assignmnent,
 * It can either be a singular modification (e.g. a=1) or it can be a modification with nested modifications
 *  (e.g. a redeclare statement)
 *
 * The mod 'name' can be explicitly provided instead of discovered
 *
 * For redeclare modifications:
 * - 'redeclare' stores the redeclared type (string), e.g., "Package.NewType", or undefined if not a redeclare
 * - 'value' stores the binding expression only if there's an assignment (=), otherwise undefined
 *   Example: `redeclare NewRecordType record = localRecordInstance`
 *            -> redeclare = "NewRecordType", value = "localRecordInstance"
 *   Example: `redeclare NewType myParam`
 *            -> redeclare = "NewType", value = undefined
 */
export class Modification {
  empty = false;
  /** Declaration of a component redeclaration, undefined otherwise */
  redeclaration?: Redeclaration;
  modelicaPath = "";
  constructor(
    basePath = "",
    public name = "",
    public value: any,
    public mods: Modification[] = [],
    public final = false,
    public redeclare?: string, // the redeclared type path, undefined if not a redeclare
    public recordBinding = false, // true if this modification is a binding to a record type
  ) {
    this.modelicaPath = [basePath, name].filter((s) => s !== "").join(".");
    if (this.modelicaPath) {
      // only register the mod if it has a path
      modStore.set(this.modelicaPath, this);
    }
  }
}
