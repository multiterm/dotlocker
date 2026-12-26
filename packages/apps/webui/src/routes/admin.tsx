import { createRoute } from "@tanstack/react-router";
import { UserAccess } from "~webui/features/access/UserAccess";
import { Credentials } from "~webui/features/settings/Credentials";
import { AdminLayoutRoute } from "./admin-layout";
import { SettingsLayoutRoute } from "./settings-layout";

export const UsersRoute = createRoute({
  getParentRoute: () => AdminLayoutRoute,
  path: "/users",
  component: UserAccess,
});

export const TokensRoute = createRoute({
  getParentRoute: () => SettingsLayoutRoute,
  path: "/settings/api-keys",
  component: Credentials,
});
