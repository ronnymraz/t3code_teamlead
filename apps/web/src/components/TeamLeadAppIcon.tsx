import appIconUrl from "../../../../assets/prod/teamlead-web-icon-192x192.png";

export function TeamLeadAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
