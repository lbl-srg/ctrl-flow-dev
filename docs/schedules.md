# Schedules

Specification of the equipment schedules: how a template declares them, and the tables which the parser builds from them in `templates.json`. The client does not display them yet.

All references are to the [Modelica Language Specification 3.7](https://specification.modelica.org/maint/3.7/MLS.html) (MLS).

Implementation: [schedule.ts](../server/src/parser/schedule.ts), [modelica-uri.ts](../server/src/parser/modelica-uri.ts). Tests: [schedule.test.ts](../server/tests/integration/parser/schedule.test.ts), with the package `SchedulePackage`.

## Motivation

A schedule lists the parameters of the equipment of a project, one row per piece of equipment. Its columns are defined in the library, in a Modelica record or, in the future, in an Excel file. They include default values, bounds and conditions, which depend on each other and on the configuration: they are only right if the modifications, redeclarations and references of the record are applied as Modelica specifies.

## Source

A template lists the sources of its schedules in its class annotation (vendor-specific annotation, MLS 18.4):

```modelica
annotation(__ctrlFlow(
  routing="template",
  schedule={"modelica:/Buildings.Templates.AirHandlersFans.Data.VAVMultiZone"}));
```

The value is an array constructor (MLS 10.4) of string literals (MLS 2.4.4), with at least one. Each string is a URI of the Modelica scheme (MLS 13.6):

```
uri            = class-uri | resource-uri
class-uri      = scheme class-name
resource-uri   = scheme class-name "/" [ path ]
scheme         = "modelica:/" | "modelica://"
class-name     = unquoted name, percent-encoded
path           = { segment "/" } [ segment ]
```

1. A URI with a slash after the package name refers to a resource, otherwise to a class. The type of the source only depends on this, never on a file extension.
2. `modelica://` is deprecated and has the same meaning as `modelica:/`. The scheme is case-insensitive. Everywhere else, the URI is written in the recommended form, `modelica:/<class name>`.
3. The class must be a record, or a short class definition of a record.
4. The second segment of a URI must not be the name of a class in the package. `modelica://Buildings/Templates/AirHandlersFans/Data/VAVMultiZone.mo` is therefore an error.
5. Resources are reserved for Excel files, e.g. `modelica:/Buildings/Resources/Data/Templates/AirHandlersFans/VAVMultiZone.xlsx`. They are not supported yet: they are an error.

Any error stops the generation of `templates.json`, with the template and the URI in the message.

## Configuration record

The expressions of a schedule refer to the configuration parameters of the template, as in `cfg.typFanSup <> Fan.None`. The component which provides them has an instance annotation:

```modelica
parameter Buildings.Templates.AirHandlersFans.Configuration.PartialAirHandler cfg
  "Configuration parameters"
  annotation (Dialog(enable=false), __ctrlFlow(routing="configuration"));
```

1. The annotation applies to a component of the schedule record, declared or inherited, whose type is a record. The name of the component has no meaning.
2. It is read from the original declaration, including its constraining clause (MLS 7.3.2.1), and still applies after a redeclaration. On a redeclaration, `__ctrlFlow(routing=...)` is an error. Annotations on a redeclaration in a modifier are deprecated (MLS 7.3).
3. The components of nested records are not considered.
4. A schedule record has exactly one such component. None or several is an error.
5. It cannot be combined with `__ctrlFlow(enable=false)`, which excludes the component from parsing.

## Output

In `templates.json`:

- `templates[].scheduleUris`: URIs of the schedules of the template, in the recommended form.
- `scheduleOptions`: object with a `Table` for each URI.

### Table

```typescript
interface Table {
  configuration: { instanceName: string; type: string }; // type after redeclaration
  columns: Column[]; // tree of headers
  cells: Cell[]; // filled at UI runtime
}

type Column = LeafColumn | RecordColumn | DialogColumn;
type Value = number | string | boolean | Expression;

// Component of a simple type
interface LeafColumn {
  kind: "leaf";
  instanceName: string; // relative to the schedule record, e.g. "ctl.k"
  label: string; // description string, or name of the component
  type: string; // class after redeclaration
  value?: Value; // default binding
  final?: true; // the value cannot be modified
  dimensions?: Value[]; // array dimensions, ":" if unknown
  enable?: Value; // Dialog(enable=...); absent if always enabled
  unit?: Value;
  displayUnit?: Value;
  min?: Value;
  max?: Value;
  start?: Value;
}

// Nested record
interface RecordColumn {
  kind: "group";
  // instanceName, label, type, value, final, dimensions, enable: as above
  children: Column[];
}

// Tab or group of the parameter dialog
interface DialogColumn {
  kind: "group";
  label: string;
  children: Column[];
}

interface Cell {
  rowIndex: number;
  columnInstanceName: string; // instanceName of a LeafColumn
  value: string | number | boolean | null;
}
```

`Expression` and the two kinds of strings, references and string literals, are the ones of the [linkage schema](linkage-schema.md).

### Columns

1. The columns are the components of the record, declared then inherited (MLS 7.1), and recursively the ones of its nested records. Parameters, `final` parameters and constants are all included, since other columns may refer to them.
2. The components with `__ctrlFlow(enable=false)` or `outer` are excluded.
3. The components of the default tab and group come first, then the groups and the tabs of `Dialog` (MLS 18.10), in the order of the first component of each. A component with both a tab and a group is in the group, which is in the tab.

For example, if `param1` has no `Dialog` annotation, `param2` and `param3` have the group `G1`, and `rec` is a record with the tab `T` and the group `G2`:

```
        |      G1         |        T        |
        |                 |       G2        |
        |                 |       rec       |
 param1 | param2 | param3 | param4 | param5 |
```

### Modifications

1. The modifications are merged from the outermost to the innermost (MLS 7.2.3): the first one which provides a value or an attribute applies. They are hierarchical: `a(x=1)` modifies `a.x`, never `a.sub.x`. A modifier `a.b=1` is the same as `a(b=1)` (MLS 7.2.4).
2. The modifiers of short class definitions apply (MLS 4.6.1), and for the attributes the ones of the type and of its base types.
3. After a redeclaration, the modifiers of the replaced declaration do not apply, except the ones of the constraining type. If the original declaration has no constraining clause, these are its own modifiers, including its binding (MLS 7.3.2). The array dimensions are preserved if they are not redeclared (MLS 7.3).
4. A column is `final` if its declaration or one of its modifiers is `final`, if it is an element of a `final` record (MLS 7.2.6), or if it is a constant.
5. If a record has a binding, so does its column. If the binding is a name, the binding of its elements follows (MLS 7.2.3): with `x5 = x3`, `x5.a` has the value `x3.a`. Otherwise, as for a record constructor, its elements have no `value`: the one of the record applies.
6. The dimensions are ordered as follows: the ones after the name of the component, the ones of the component clause (MLS 7.3), the ones of the type (MLS 4.6.1).

### References

1. A name is looked up in the class where it is written (MLS 5.3). The name in a modifier is looked up in the class which contains the modifier, not in the modified class (MLS 7.2).
2. If it is a component, it is written relative to the schedule record. In the nested record `a`, `y=x` gives the value `a.x` to the column `a.y`.
3. Otherwise it is written with its full class name, e.g. `Buildings.Templates.Components.Types.Fan.None`.
4. A reference is never replaced with the value of the parameter, as the user may change this value.
5. A name which is not found is an error.

## Out of scope

- Reading Excel files, including their layout and how they identify the configuration.
- Displaying and filling the schedules in the client.

## Known limitations

Exported as written by modelica-json. The names they contain are not resolved:

- Arithmetic expressions, references with subscripts and array constructors, as text: `"0.3*VAirCooSet_flow_max"`, `"pressure.dp[1]"`, `"{1,2}"` (#191).
- Function calls and `for` expressions, with the operators `function_call` and `for` (#487).

Explicit errors:

- Redeclaration of a class in a modifier of a record.
- Reference to a component of an enclosing class which is not a constant, as in the modifiers of a short class definition declared in a record.
- URI with a quoted class identifier, a query or a fragment.
- Long class definition of a type, as `type T extends Real; end T;`.
- A class without modelica-json output. This is the case of a class which is only used by a short class definition, as `SingleSpeed.Generic` in `record Carrier_Centurion_50PG06 = SingleSpeed.Generic(...)`.

Silent, as they are lost before the schedules are built:

- `parameter Real a, b;`: the parser only keeps the first component.
- The components inherited from the Modelica Standard Library, which the parser does not load, except `Modelica.Units`.
- The description string of a modifier, which overrides the one of the component (MLS 7.2).
- The prefix `each` (MLS 7.2.5). In an array of records, an array value is the value of one element if `each` is present, and has one value per element otherwise.
- A redeclaration in a modifier with a class declared further in the same file: the parser logs `Unable to find mod type` and ignores it.

## Acceptance criteria

- The cases listed in the tests give the expected columns.
- Both forms of a class URI give the same schedule.
- Each URI in `scheduleUris` is a key of `scheduleOptions`.
- Each violation of the rules of the sections "Source" and "Configuration record" fails with an explicit error.
