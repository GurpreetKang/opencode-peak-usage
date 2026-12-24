// Minimal server part so OpenCode loads the package from opencode.json and
// exposes its TUI part. The GUI part is loaded by OpenCode Desktop from the
// same package entry; all runtime behavior lives in gui/ and tui/.
import { Plugin } from "@opencode/plugin";

export default Plugin.define({
  id: "peak-usage",
  setup() {},
});
