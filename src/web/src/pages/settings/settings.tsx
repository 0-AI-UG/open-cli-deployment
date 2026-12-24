import { PageShell, PageHeader } from "../../components/ui.tsx";
import { TabBar } from "../../components/tab-bar.tsx";
import { useHashParam } from "../../hooks/use-hash-param.ts";
import { InfrastructureSettings } from "./infrastructure-settings.tsx";
import { BuildSettings } from "./build-settings.tsx";
import { PanelSettings } from "./panel-settings.tsx";
import { UsersSettings } from "./users-settings.tsx";

type SettingsSection = "infrastructure" | "build" | "panel" | "users";

const SECTIONS: Array<{ key: SettingsSection; label: string }> = [
  { key: "infrastructure", label: "Infrastructure" },
  { key: "build", label: "Build" },
  { key: "panel", label: "Panel" },
  { key: "users", label: "Users" },
];

export function SettingsPage() {
  const [section, setSection] = useHashParam("section", SECTIONS.map((item) => item.key), "infrastructure");
  return (
    <PageShell>
      <PageHeader title="Settings" description="Storage, base domains, Hetzner, build connections, panel, and user access." />
      <TabBar tabs={SECTIONS} active={section} onChange={setSection} />
      {section === "infrastructure" && <InfrastructureSettings />}
      {section === "build" && <BuildSettings />}
      {section === "panel" && <PanelSettings />}
      {section === "users" && <UsersSettings />}
    </PageShell>
  );
}
