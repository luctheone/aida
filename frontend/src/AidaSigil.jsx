import React from 'react';
import './aida-sigil.css';

/** Static triangle and vertical axis. The mark never implies activity. */
export default function AidaSigil({size=36,className=''}) {
  return <svg className={`aida-sigil ${className}`} width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
    <path className="aida-sigil__axis" d="M18 3v30"/>
    <path className="aida-sigil__triangle" d="M18 4.5 30 24.75H6L18 4.5Z"/>
  </svg>;
}
