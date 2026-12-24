import { NeoSelect } from "./neo-select.tsx";
import { joinDomain, splitDomain } from "../../../shared/base-domains.ts";

/** A hostname as a free part plus one of the panel's base domains. */
export function DomainPicker({ value, baseDomains, onChange }: {
  value: string;
  baseDomains: string[];
  onChange: (domain: string) => void;
}) {
  const { base, subdomain } = splitDomain(value, baseDomains) ?? { base: baseDomains[0] ?? "", subdomain: "" };
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <input
        type="text"
        className="min-w-0 flex-1 font-mono"
        aria-label="Subdomain"
        placeholder="subdomain"
        value={subdomain}
        onChange={(event) => onChange(joinDomain(event.target.value.trim().toLowerCase(), base))}
      />
      <span className="text-muted">.</span>
      <div className="min-w-0 flex-1">
        <NeoSelect
          value={base}
          options={baseDomains.map((domain) => ({ value: domain, label: domain }))}
          onChange={(next) => onChange(joinDomain(subdomain, next))}
        />
      </div>
    </div>
  );
}
