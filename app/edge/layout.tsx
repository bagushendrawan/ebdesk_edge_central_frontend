import { ReactNode } from "react";

export default function EdgeLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <main>{children}</main>
    </>
  );
}
