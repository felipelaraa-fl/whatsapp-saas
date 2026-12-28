import { registry } from "./registry";
import { echoTool } from "./tools/echo";
import { scheduleLinkTool } from "./tools/schedule-link";
import { scheduleHighLevelTool } from "./tools/schedule-highlevel";
import { checkAvailabilityTool } from "./tools/check-availability";
import { customWebhookTool } from "./tools/custom-webhook";
import { dentalsoftCheckAvailabilityTool } from "./tools/dentalsoft-check-availability";
import { dentalsoftBookTool } from "./tools/dentalsoft-book";
import { dentalsoftManageTool } from "./tools/dentalsoft-manage";
import { transferirEquipoTool } from "./tools/transferir-equipo";

registry.register(echoTool);
registry.register(scheduleLinkTool);
registry.register(scheduleHighLevelTool);
registry.register(checkAvailabilityTool);
registry.register(customWebhookTool);
registry.register(dentalsoftCheckAvailabilityTool);
registry.register(dentalsoftBookTool);
registry.register(dentalsoftManageTool);
registry.register(transferirEquipoTool);

export { registry };
export type {
  Tool,
  ToolContext,
  ToolResult,
  ToolSensitivity,
} from "./core/tool";
