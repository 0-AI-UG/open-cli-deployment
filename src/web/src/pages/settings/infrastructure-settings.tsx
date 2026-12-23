import { useState, useEffect } from "react";
import { get, put } from "../../api/client.ts";
import { Card, CardHeader, Btn, Badge, Checkbox, Field, DataRow, SkeletonCard, showToast } from "../../components/ui.tsx";
import { Database, Globe, Save } from "lucide-react";
import { HetznerIcon } from "../../components/brand-icons";

const FORM_FOOTER = "flex flex-wrap justify-end gap-2 border-t bg-subtle/40 px-4 py-3";

export function InfrastructureSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState({ hetzner: false, s3: false });
  const [form, setForm] = useState({
    hetzner_api_token: "", s3_endpoint: "", s3_region: "", s3_access_key: "", s3_secret_key: "",
    default_domain_suffix: "",
    manage_dns: false,
  });
  const [storageEditing, setStorageEditing] = useState(false);
  const [hetznerEditing, setHetznerEditing] = useState(false);
  const [domainEditing, setDomainEditing] = useState(false);

  const apply = (s: any) => {
    setStatus({ hetzner: s.hetzner_configured === true, s3: s.s3_configured === true });
    setForm({
      hetzner_api_token: s.hetzner_api_token ?? "",
      s3_endpoint: s.s3_endpoint ?? "",
      s3_region: s.s3_region ?? "",
      s3_access_key: s.s3_access_key ?? "",
      s3_secret_key: s.s3_secret_key ?? "",
      default_domain_suffix: s.default_domain_suffix ?? "",
      manage_dns: s.manage_dns === true,
    });
  };

  const load = () => get("/api/settings").then(apply).catch(() => {}).finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  const setF = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async (payload: Record<string, string | boolean>, done: () => void, message: string) => {
    setSaving(true);
    try {
      await put("/api/settings", payload);
      await load();
      showToast(message, "success");
      done();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <><SkeletonCard rows={2} label="Loading settings" /><SkeletonCard rows={1} /></>;

  return (
    <>
      <Card className="overflow-hidden">
        <CardHeader
          icon={<Database size={15} />}
          title="Object storage"
          description="Any S3-compatible service, for buckets, app storage and backups"
          actions={<Btn size="xs" onClick={() => setStorageEditing((open) => !open)}>{storageEditing ? "Close" : "Edit"}</Btn>}
        />
        {!storageEditing && <>
          <DataRow label="Status">{status.s3 ? <Badge tone="success">Connected</Badge> : <Badge>Not configured</Badge>}</DataRow>
          {status.s3 && <DataRow label="Endpoint" mono>{form.s3_endpoint}</DataRow>}
        </>}
        {storageEditing && <div className="animate-slide-up">
          <div className="px-4">
            <Field divider label="Endpoint" align="start" hint="The service's HTTPS address without a bucket name. Apps with storage bindings need a redeploy after it changes.">
              <input type="text" className="font-mono" value={form.s3_endpoint} onChange={setF("s3_endpoint")} placeholder="https://s3.example.com" autoComplete="off" />
            </Field>
            <Field divider label="Region">
              <input type="text" className="font-mono" value={form.s3_region} onChange={setF("s3_region")} placeholder="eu-central-1" autoComplete="off" />
            </Field>
            <Field divider label="Access key">
              <input type="password" value={form.s3_access_key} onChange={setF("s3_access_key")} placeholder="S3 access key" autoComplete="off" />
            </Field>
            <Field divider label="Secret key" align="start" hint="Stored encrypted. Clear both key fields and save to disconnect object storage.">
              <input type="password" value={form.s3_secret_key} onChange={setF("s3_secret_key")} placeholder="S3 secret key" autoComplete="new-password" />
            </Field>
          </div>
          <div className={FORM_FOOTER}>
            <Btn onClick={() => setStorageEditing(false)}>Cancel</Btn>
            <Btn variant="primary" loading={saving} onClick={() => save({
              s3_endpoint: form.s3_endpoint,
              s3_region: form.s3_region,
              s3_access_key: form.s3_access_key,
              s3_secret_key: form.s3_secret_key,
            }, () => setStorageEditing(false), "Object storage saved")}><Save size={14} /> Save</Btn>
          </div>
        </div>}
      </Card>

      <Card className="overflow-hidden">
        <CardHeader
          icon={<HetznerIcon size={15} />}
          title="Hetzner Cloud"
          description="Optional, for renting servers and volumes and creating DNS records from OCD"
          actions={<Btn size="xs" onClick={() => setHetznerEditing((open) => !open)}>{hetznerEditing ? "Close" : "Edit"}</Btn>}
        />
        {!hetznerEditing && <DataRow label="Status">{status.hetzner ? <Badge tone="success">Connected</Badge> : <Badge>Not configured</Badge>}</DataRow>}
        {hetznerEditing && <div className="animate-slide-up">
          <div className="px-4">
            <Field divider label="API token" align="start" hint="Needs read & write access. Removing it also turns automatic DNS records off. Servers you add yourself with ocd servers add do not need it.">
              <input type="password" value={form.hetzner_api_token} onChange={setF("hetzner_api_token")} placeholder="Hetzner API token" autoComplete="new-password" />
            </Field>
          </div>
          <div className={FORM_FOOTER}>
            <Btn onClick={() => setHetznerEditing(false)}>Cancel</Btn>
            <Btn variant="primary" loading={saving} onClick={() => save({ hetzner_api_token: form.hetzner_api_token }, () => setHetznerEditing(false), "Hetzner token saved")}><Save size={14} /> Save</Btn>
          </div>
        </div>}
      </Card>

      <Card className="overflow-hidden">
        <CardHeader
          icon={<Globe size={15} />}
          title="App domain"
          description={form.default_domain_suffix || "No default app domain"}
          actions={<Btn size="xs" onClick={() => setDomainEditing((open) => !open)}>{domainEditing ? "Close" : "Edit"}</Btn>}
        />
        {!domainEditing && <>
          <DataRow label="App domain" mono>{form.default_domain_suffix || <span className="font-sans text-sm text-muted">Not set</span>}</DataRow>
          <DataRow label="DNS records">{form.manage_dns ? <Badge tone="success">Automatic</Badge> : <Badge>Manual</Badge>}</DataRow>
        </>}
        {domainEditing && <div className="animate-slide-up">
          <div className="px-4">
            <Field divider label="App domain" align="start" hint="An app without its own domain gets its name under this domain.">
              <input type="text" className="font-mono" value={form.default_domain_suffix} onChange={setF("default_domain_suffix")} placeholder="apps.example.com" />
            </Field>
            <Field divider label="DNS records" align="start" hint={status.hetzner
              ? "OCD creates the A record of every public app under the app domain and removes it with the app. It never touches records it did not create. The domain's DNS must be in the connected Hetzner project."
              : "Connect Hetzner Cloud above to let OCD create the records."}>
              <Checkbox label="Create automatically" checked={form.manage_dns} disabled={!status.hetzner && !form.manage_dns} onChange={(manage_dns) => setForm((f) => ({ ...f, manage_dns }))} />
            </Field>
          </div>
          <div className={FORM_FOOTER}>
            <Btn onClick={() => setDomainEditing(false)}>Cancel</Btn>
            <Btn variant="primary" loading={saving} onClick={() => save({ default_domain_suffix: form.default_domain_suffix, manage_dns: form.manage_dns }, () => setDomainEditing(false), "App domain saved")}><Save size={14} /> Save</Btn>
          </div>
        </div>}
      </Card>
    </>
  );
}
