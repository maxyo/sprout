import {App as AntdApp, ConfigProvider} from 'antd';
import ruRU from 'antd/locale/ru_RU';
import {createContext, useCallback, useContext, useEffect, useMemo, useState} from 'react';
import type {ReactNode} from 'react';
import {buildPanelTheme, readStoredColorScheme, storeColorScheme} from './theme';
import type {PanelColorScheme} from './theme';

type ColorSchemeContextValue = {
    scheme: PanelColorScheme;
    setScheme: (next: PanelColorScheme) => void;
};

const ColorSchemeContext = createContext<ColorSchemeContextValue | null>(null);

function preferredScheme(): PanelColorScheme {
    const stored = readStoredColorScheme();
    if (stored !== null) return stored;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function PanelThemeProvider({children}: {children: ReactNode}): ReactNode {
    const [scheme, setSchemeState] = useState<PanelColorScheme>(preferredScheme);
    useEffect(() => {
        document.documentElement.dataset.scheme = scheme;
    }, [scheme]);

    const setScheme = useCallback((next: PanelColorScheme): void => {
        setSchemeState(next);
        storeColorScheme(next);
    }, []);

    const value = useMemo<ColorSchemeContextValue>(() => ({scheme, setScheme}), [scheme, setScheme]);

    return (
        <ColorSchemeContext.Provider value={value}>
            <ConfigProvider locale={ruRU} theme={buildPanelTheme(scheme)}>
                <AntdApp>{children}</AntdApp>
            </ConfigProvider>
        </ColorSchemeContext.Provider>
    );
}

export function useColorScheme(): ColorSchemeContextValue {
    const value = useContext(ColorSchemeContext);
    if (value === null) {
        throw new Error('useColorScheme must be used inside PanelThemeProvider');
    }
    return value;
}
