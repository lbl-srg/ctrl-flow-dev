/**
 * URIs of the Modelica scheme (MLS 13.6 External Resources)
 *
 * Specification: docs/schedules.md, "Source"
 */
import { isClassName } from "./names";

export type ModelicaUri =
  | { kind: "class"; className: string }
  | { kind: "resource"; packageName: string; path: string[] };

/**
 * Parses a Modelica URI. It refers to a resource if it has a slash after the
 * package name, otherwise to a class. The deprecated form, with the package
 * name as the authority (`modelica://A.B`), has the same meaning.
 */
export function parseModelicaUri(uri: string): ModelicaUri {
  const colon = uri.indexOf(":");
  // Scheme names are case-insensitive
  if (uri.slice(0, colon).toLowerCase() !== "modelica") {
    throw new Error(`Not a URI of the modelica scheme: ${uri}`);
  }
  if (/[?#]/.test(uri)) {
    throw new Error(`Query and fragment are not supported: ${uri}`);
  }
  let hierarchy = uri.slice(colon + 1);
  if (hierarchy.startsWith("//")) {
    hierarchy = hierarchy.slice(1);
  }
  if (!hierarchy.startsWith("/")) {
    throw new Error(`Missing / before the package name: ${uri}`);
  }
  const [name, ...path] = hierarchy
    .slice(1)
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw new Error(`Invalid percent-encoding: ${uri}`);
      }
    });
  if (!isClassName(name)) {
    throw new Error(
      `Not a class name, or a quoted class identifier, which is not ` +
        `supported: ${name} in ${uri}`,
    );
  }
  return path.length
    ? { kind: "resource", packageName: name, path }
    : { kind: "class", className: name };
}

/** URI of a class, in the recommended form */
export function formatClassUri(className: string): string {
  return `modelica:/${className}`;
}
