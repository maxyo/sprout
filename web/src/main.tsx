import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {App} from './App';
import {Button, PanelThemeProvider, Result} from './ui';
import {createBrowserRouter, RouterProvider} from 'react-router-dom';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {MotionConfig} from 'motion/react';

const container = document.getElementById('root');
if (container === null) {
    throw new Error('Panel root element is missing');
}

const router = createBrowserRouter(
    [
        {
            path: '*',
            element: <App />,
            errorElement: (
                <Result
                    status="error"
                    title="Не удалось открыть панель"
                    subTitle="Обновите страницу. Если ошибка повторится, проверьте версию интерфейса."
                    extra={
                        <Button
                            onClick={() => {
                                window.location.reload();
                            }}
                        >
                            Обновить
                        </Button>
                    }
                />
            ),
        },
    ],
    {basename: '/panel'},
);
const queryClient = new QueryClient({
    defaultOptions: {queries: {retry: 1, staleTime: 15000, refetchOnWindowFocus: true}},
});
createRoot(container).render(
    <StrictMode>
        <PanelThemeProvider>
            <MotionConfig reducedMotion="user">
                <QueryClientProvider client={queryClient}>
                    <RouterProvider router={router} />
                </QueryClientProvider>
            </MotionConfig>
        </PanelThemeProvider>
    </StrictMode>,
);
