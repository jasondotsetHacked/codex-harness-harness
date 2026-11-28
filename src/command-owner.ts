import { CommandAuth } from "./command-auth.js";
import { State } from "./state.js";

const args = process.argv.slice(2);
if (args.length > 1 || args.length === 1 && args[0] !== "--rotate") {
  console.error("Usage: command-owner [--rotate]");
  process.exitCode = 1;
} else {
  const state = new State();
  try {
    const { token } = new CommandAuth(state).owner(args.length === 1);
    process.stdout.write(token + "\n");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not issue an owner token");
    process.exitCode = 1;
  } finally { state.close(); }
}
