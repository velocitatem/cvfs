import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
    title: "cvfs",
    description: "CV File System — manage your resume like code: branch, version, and tailor for different roles while preserving ATS formatting",
};

const themeBootstrap = `
(() => {
  try {
    const stored = localStorage.getItem('cvfs-theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = stored === 'dark' || stored === 'light' ? stored : (prefersDark ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
  } catch {
    document.documentElement.dataset.theme = 'light';
  }
})();
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
    return (
        <html lang="en" suppressHydrationWarning>
            <body>
                <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
                {children}
            </body>
        </html>
    );
}
