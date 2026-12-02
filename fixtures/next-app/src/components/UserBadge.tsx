export interface BadgeProps {
  name: string;
}

export function UserBadge({ name }: BadgeProps) {
  return <span className="badge">{name}</span>;
}
