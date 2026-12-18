export function BrandMark({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={`brand-mark brand-mark-${size}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none">
        <path
          d="M12 1.9c.55 5.6 4.5 9.55 10.1 10.1-5.6.55-9.55 4.5-10.1 10.1C11.45 16.5 7.5 12.55 1.9 12 7.5 11.45 11.45 7.5 12 1.9Z"
          fill="currentColor"
        />
      </svg>
    </span>
  );
}
