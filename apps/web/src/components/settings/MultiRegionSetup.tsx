import { APP_REPOSITORY_URL } from "@t3tools/shared/appRepository";
import { T, Var } from "gt-react";

import { useSettingsScope } from "./SettingsScopeContext";

export function MultiRegionSetup() {
  const { environment } = useSettingsScope();
  if (!environment) return null;
  return (
    <div className="space-y-1 text-sm wrap-anywhere">
      <p>
        <T>
          Connect{" "}
          <strong>
            <Var>{environment.label}</Var>
          </strong>{" "}
          to your relay. In that machine’s p0code data folder, create{" "}
          <code>plugins/multi-region/config.json</code> with the p0server addresses, tokens and
          Cloudflare settings.
        </T>
      </p>
      <a
        href={`${APP_REPOSITORY_URL}/blob/main/docs/user/multi-region.md`}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline underline-offset-2"
      >
        <T>Setup guide and example configuration</T>
      </a>
    </div>
  );
}
