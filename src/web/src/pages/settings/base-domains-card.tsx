import { useEffect, useState } from "react";
import { Globe, Plus, Save, X } from "lucide-react";
import { get, put } from "../../api/client.ts";
import { Badge, Btn, Card, CardHeader, CopyButton, DataRow, showToast } from "../../components/ui.tsx";
import type { BaseDomain } from "../../types.ts";

export function BaseDomainsCard() {
  const [bases, setBases] = useState<BaseDomain[]>([]);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);

  const load = () => get("/api/base-domains").then(setBases).catch((error) => showToast(error.message, "error"));
  useEffect(() => { load(); }, []);

  const save = async () => {
    setSaving(true);
    try {
      await put("/api/settings", { base_domains: draft!.filter((domain) => domain.trim()) });
      await load();
      showToast("Base domains saved", "success");
      setDraft(null);
    } catch (error: any) {
      showToast(error.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const target = bases.find((base) => base.wildcard.record)?.wildcard.record?.value;
  return (
    <Card className="overflow-hidden">
      <CardHeader
        icon={<Globe size={15} />}
        title="Base domains"
        description="Every public app gets an address under one of these. The first is the default."
        actions={<Btn size="xs" onClick={() => setDraft(draft ? null : bases.length ? bases.map((base) => base.domain) : [""])}>{draft ? "Close" : "Edit"}</Btn>}
      />
      {!draft && <>
        {bases.length === 0 && <DataRow label="Base domains"><span className="text-muted">Not set</span></DataRow>}
        {bases.map((base, index) => (
          <DataRow key={base.domain} label={<span className="inline-flex items-center gap-2"><span className="font-mono text-xs">{base.domain}</span>{index === 0 && <Badge>Default</Badge>}</span>}>
            <span className="text-xs text-muted">{base.apps.length} app{base.apps.length === 1 ? "" : "s"}</span>
            <span title={base.wildcard.message}>
              {base.wildcard.status === "correct"
                ? <Badge tone="success">Wildcard set</Badge>
                : <Badge tone={base.wildcard.status === "conflicting" ? "danger" : "warning"}>{base.wildcard.status === "conflicting" ? "Wildcard points elsewhere" : "No wildcard"}</Badge>}
            </span>
          </DataRow>
        ))}
        {target && bases.some((base) => base.wildcard.status !== "correct") && (
          <p className="flex items-center gap-1 border-t bg-subtle/40 px-4 py-2.5 text-xs text-muted">
            At your DNS provider, create one A record named <code className="font-mono text-fg">*.your-domain</code> with value <code className="font-mono text-fg">{target}</code> <CopyButton text={target} />
          </p>
        )}
      </>}
      {draft && <div className="animate-slide-up">
        <div className="space-y-2 px-4 py-3">
          {draft.map((domain, index) => (
            <div key={index} className="flex items-center gap-2">
              <input
                type="text"
                className="min-w-0 flex-1 font-mono"
                aria-label={`Base domain ${index + 1}`}
                placeholder="apps.example.com"
                value={domain}
                onChange={(event) => setDraft(draft.map((entry, i) => i === index ? event.target.value : entry))}
              />
              {index === 0
                ? <Badge>Default</Badge>
                : <Btn size="xs" variant="ghost" onClick={() => setDraft([domain, ...draft.filter((_, i) => i !== index)])}>Make default</Btn>}
              <Btn size="xs" variant="ghost" ariaLabel={`Remove ${domain || "base domain"}`} onClick={() => setDraft(draft.filter((_, i) => i !== index))}><X size={13} /></Btn>
            </div>
          ))}
          <Btn size="xs" onClick={() => setDraft([...draft, ""])}><Plus size={13} /> Add domain</Btn>
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t bg-subtle/40 px-4 py-3">
          <Btn onClick={() => setDraft(null)}>Cancel</Btn>
          <Btn variant="primary" loading={saving} onClick={save}><Save size={14} /> Save</Btn>
        </div>
      </div>}
    </Card>
  );
}
