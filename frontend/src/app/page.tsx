import { Footer } from "@/components/app/shell";
import { Hero } from "@/components/landing/hero";
import { Closing, HowItWorks, Library, LiveGovernance, Security, Settled, TwoBids } from "@/components/landing/sections";
import { appConfig } from "@/lib/server/config";
import { governance } from "@/lib/server/governance";

export default async function Home() {
  const config = appConfig();
  const gov = await governance();
  const proof = `${config.networkLabel} · ContractsLibrary · ${config.tests.onChain} on-chain tests`;
  return (
    <>
      <main className="landing">
        <Hero proof={proof} liveCount={gov.actions.length} />
        <HowItWorks />
        <TwoBids />
        <Settled />
        <Library />
        <Security tests={config.tests.onChain} repo={config.repoUrl} />
        <LiveGovernance gov={gov} />
        <Closing />
      </main>
      <Footer />
    </>
  );
}
