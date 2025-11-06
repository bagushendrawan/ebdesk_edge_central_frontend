import { ReactNode } from "react";

export default function EdgeDetectionLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <>
      <main>{children}</main>
    </>
  );
}
