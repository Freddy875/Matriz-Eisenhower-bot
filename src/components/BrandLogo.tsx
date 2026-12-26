interface BrandLogoProps {
  size?: number;
  className?: string;
}

export function BrandLogo({ size = 48, className = '' }: BrandLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Logo Matriz Eisenhower"
      className={className}
    >
      <rect width="64" height="64" rx="14" fill="#000000" stroke="#E5172B" strokeWidth="2" />
      <rect x="9" y="9" width="20" height="20" rx="5" fill="#E5172B" />
      <rect
        x="35"
        y="9"
        width="20"
        height="20"
        rx="5"
        fill="#9E0F1C"
        stroke="#E5172B"
        strokeWidth="2.5"
      />
      <rect
        x="9"
        y="35"
        width="20"
        height="20"
        rx="5"
        fill="none"
        stroke="#E5172B"
        strokeWidth="2.5"
      />
      <rect
        x="35"
        y="35"
        width="20"
        height="20"
        rx="5"
        fill="none"
        stroke="#E5172B"
        strokeWidth="2.5"
      />
    </svg>
  );
}
