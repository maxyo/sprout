import type {ReactNode} from 'react';
import logoUrl from '../../../logo.svg?url';

export function BrandLogo({size = 48, decorative = false}: {size?: number; decorative?: boolean}): ReactNode {
    return (
        <img
            className="brand-mark"
            src={logoUrl}
            width={size}
            height={size}
            alt={decorative ? '' : 'Sprout'}
            aria-hidden={decorative || undefined}
        />
    );
}
