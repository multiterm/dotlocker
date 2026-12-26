import { createRoute } from "@tanstack/react-router";
import { IntegrationCatalog } from "~webui/features/integrations/IntegrationCatalog";
import { SettingsLayoutRoute } from "./settings-layout";

export const IntegrationsRoute = createRoute({
  getParentRoute: () => SettingsLayoutRoute,
  path: "/settings/integrations",
  component: IntegrationCatalog,
});
