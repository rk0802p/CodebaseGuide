import { getGreeting } from 'core';

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col items-center justify-center p-8 text-center">
      <h1 className="text-4xl font-bold tracking-tight">CodeTour</h1>
      <p className="mt-3 text-neutral-400">{getGreeting('web')}</p>
    </main>
  );
}
