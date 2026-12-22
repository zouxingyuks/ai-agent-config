import { Plugin } from "@opencode/plugin/tui";
import { PermissionAuditRpc } from "./rpc";

export default Plugin.define({
  id: "permission-audit.tui",
  setup(context) {
    const audit = context.client.rpc(PermissionAuditRpc);
    const location = context.location ?? context.data.location.default();
    return audit.events.on("writeFailed", (event) => {
      if (event.location?.directory !== location.directory) return;
      const { message } = event.data as { message: string };
      context.ui.toast.show({ title: "Permission audit", message, variant: "error" });
    });
  },
});
