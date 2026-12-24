import { useEffect, useState } from "react";
import { Save } from "lucide-react";
import { get, put } from "../api/client.ts";
import type { BaseDomain } from "../types.ts";
import { splitDomain } from "../../../shared/base-domains.ts";
import { DomainPicker } from "./domain-picker.tsx";
import { Btn, InlineNotice, showToast } from "./ui.tsx";

/** Change where a public app is reachable. Containers are not restarted. */
export function AppDomainForm({ appId, domain, onClose }: { appId: number; domain: string; onClose: () => void }) {
  const [baseDomains, setBaseDomains] = useState<string[] | null>(null);
  const [value, setValue] = useState(domain);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    get("/api/base-domains").then((bases: BaseDomain[]) => {
      const domains = bases.map((base) => base.domain);
      setBaseDomains(domains);
      if (domains[0] && !splitDomain(domain, domains)) setValue(`${domain.split(".")[0]}.${domains[0]}`);
    }).catch((error) => showToast(error.message, "error"));
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const { op_id } = await put(`/api/apps/${appId}/domain`, { domain: value });
      showToast("Domain change queued", "success");
      window.location.hash = `#/engine/op/${op_id}`;
    } catch (error: any) {
      showToast(error.message, "error");
      setSaving(false);
    }
  };

  if (!baseDomains) return null;
  return (
    <div className="animate-slide-up border-b">
      <div className="space-y-2 px-4 py-3">
        {baseDomains.length === 0
          ? <InlineNotice tone="warning">Add a base domain in Settings → Infrastructure first.</InlineNotice>
          : <>
              <DomainPicker value={value} baseDomains={baseDomains} onChange={setValue} />
              <p className="text-xs text-muted">
                The app stops answering on {domain}. If its manifest sets a domain, update that too, or the next deploy changes it back.
              </p>
            </>}
      </div>
      <div className="flex justify-end gap-2 border-t bg-subtle/40 px-4 py-3">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn variant="primary" loading={saving} disabled={baseDomains.length === 0 || value === domain} onClick={save}><Save size={14} /> Save</Btn>
      </div>
    </div>
  );
}
