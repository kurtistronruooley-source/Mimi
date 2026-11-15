import { I18N } from "../../lib/i18n";
import type { ServiceProfile } from "../../lib/types";
import { SettingsHelp } from "./SettingsHelp";

export function CredentialStorageHelp({ profile, id }: {
  profile: ServiceProfile;
  id: string;
}) {
  const text = profile.credentialStorage === "dpapiFile" ? "凭据由 Windows 当前用户加密保护，界面不提供明文读取。内置凭据仍可能被逆向提取，共用阿里云额度，请仅向可信人员分发。" : profile.credentialStorage === "localFile" ? I18N.settings.credentialLocalFileHelp : I18N.settings.credentialNote;
  return <span className="credential-storage-help">
    <span>{I18N.settings.credentials}</span>
    <SettingsHelp id={id} text={text} label={`${I18N.settings.credentials}: ${I18N.settings.helpLabel}`} />
  </span>;
}
