import { resolve, relative, isAbsolute, sep, dirname, basename } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repository = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function assertPrivate(output) {
  const inside = relative(repository, output);
  if (
    !isAbsolute(inside) &&
    inside !== ".." && !inside.startsWith(".." + sep) &&
    !inside.startsWith(["task", "guessr", "private", ""].join(sep))
  ) {
    throw new Error(
      "Keep private packs outside the repository or under ignored task/guessr/private/.",
    );
  }
}

/** Check both the requested path and existing junctions before publishing
 * private answers. Reject dangling links instead of treating them as absent. */
export function privateOutput(path) {
  const output = resolve(path);
  assertPrivate(output);
  let parent = output;
  const rest = [];
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (parent === dirname(parent)) throw Error("Invalid private output directory");
    rest.push(basename(parent));
    parent = dirname(parent);
  }
  assertPrivate(resolve(realpathSync(parent), ...rest.reverse()));
  return output;
}
