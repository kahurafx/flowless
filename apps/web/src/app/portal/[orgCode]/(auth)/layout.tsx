export default function AuthLayout({ children }: LayoutProps<"/portal/[orgCode]">) {
  return (
    <main id="main" tabIndex={-1} className="mx-auto w-full max-w-md flex-1 px-4 py-8 outline-none">
      {children}
    </main>
  );
}
