import "./globals.css";
export const metadata = { title: "DB Viewer", description: "Multi-MySQL read-only viewer" };
export default function RootLayout({ children }) {
  return (
    <html lang="id">
      <body>
        <a href="#main-content" className="skipLink">
          Lewati ke konten utama
        </a>
        {children}
      </body>
    </html>
  );
}
