import { describeError } from "../platform.js";
import { Store } from "./store.js";

let store: Store | undefined;
try {
  const [command, ...args] = process.argv.slice(2);
  const options = new Set(["--workspace", "--name", "--rotate"]);
  const values = new Map<string, string>();
  if (command !== "owner") throw new Error("Usage: chh-v2 owner [--workspace ID] [--name NAME] [--rotate]");
  while (args.length) {
    const option = args.shift()!;
    if (!options.has(option) || values.has(option)) throw new Error("Invalid owner option");
    const value = option === "--rotate" ? "true" : args.shift();
    if (!value || value.startsWith("--")) throw new Error("Missing owner option value");
    values.set(option, value);
  }
  store = new Store();
  const token = store.owner(values.get("--workspace"), values.get("--name"), values.has("--rotate"));
  process.stdout.write(token + "\n");
} catch (error) {
  console.error(describeError(error));
  process.exitCode = 1;
} finally { store?.close(); }
