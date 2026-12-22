import { Rpc } from "@opencode/plugin/rpc";

export const PermissionAuditRpc = Rpc.define({
  id: "permission-audit",
  methods: {},
  events: {
    writeFailed: {
      schema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
        additionalProperties: false,
      },
    },
  },
});
