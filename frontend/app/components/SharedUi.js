import { Icon } from "./Icons";

export function Stat({ label, value, sublabel = "", icon, danger = false, onClick }) {
  const cls = `statCard${onClick ? " clickable" : ""}${danger ? " dangerStat" : ""}`;
  if (onClick) {
    return (
      <button type="button" className={cls} onClick={onClick}>
        <div className="statIcon">
          <Icon name={icon} />
        </div>
        <span>{label}</span>
        <b>{value}</b>
        {sublabel && <small className="statSub">{sublabel}</small>}
      </button>
    );
  }
  return (
    <div className={cls}>
      <div className="statIcon">
        <Icon name={icon} />
      </div>
      <span>{label}</span>
      <b>{value}</b>
      {sublabel && <small className="statSub">{sublabel}</small>}
    </div>
  );
}

export function Empty({ title, desc }) {
  return (
    <div className="empty">
      <div className="emptyIcon">
        <Icon name="database" />
      </div>
      <b>{title}</b>
      <p>{desc}</p>
    </div>
  );
}
