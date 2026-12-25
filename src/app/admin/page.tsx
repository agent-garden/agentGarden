'use client';

import { useEffect, useState } from 'react';
import { useUser, useFirestore } from '@/firebase';
import { subscribeToRead } from '@/firebase/app-check';
import { useRouter } from 'next/navigation';
import { collection, query, onSnapshot, where, orderBy, limit } from 'firebase/firestore';
import { ShieldCheck, Loader2, ArrowLeft, ShieldAlert, Key, Mail, Copy, Check, Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { NewsletterAdmin } from '@/components/newsletter/Newsletter';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import Link from 'next/link';
import { useToast } from '@/hooks/use-toast';
import { checkAdmin } from '@/app/actions/admin';
import { directories, type ListName } from '@/lib/admin-directory';
import { DirectoryPanel } from './directory-panel';

const lists = Object.keys(directories) as ListName[];

export default function AdminPage() {
  const { user, isUserLoading } = useUser();
  const firestore = useFirestore();
  const router = useRouter();
  const { toast } = useToast();

  // Guard State
  const [hasAdminClaim, setHasAdminClaim] = useState<boolean | null>(null);
  const [copiedTemplate, setCopiedTemplate] = useState(false);

  // The server checks revocation before accepting any admin grant.
  useEffect(() => {
    let cancelled = false;
    async function checkAccess() {
      if (!user) return;
      try {
        const { isAdmin } = await checkAdmin(await user.getIdToken(true));
        if (!cancelled) setHasAdminClaim(isAdmin);
      } catch {
        if (!cancelled) setHasAdminClaim(false);
      }
    }
    if (!isUserLoading && !user) router.replace('/auth?redirect=/admin');
    if (!isUserLoading && user) checkAccess();
    return () => { cancelled = true; };
  }, [user, isUserLoading, router]);

  const isAuthorized = hasAdminClaim === true;
  const isAuthLoading = isUserLoading || (user && hasAdminClaim === null);

  useEffect(() => {
    if (!isAuthLoading && !isAuthorized && user) {
      const timer = setTimeout(() => {
        if (!isAuthorized) {
          toast({ variant: "destructive", title: "Access Denied", description: "Administrative protocol required." });
          router.push('/');
        }
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [isAuthLoading, isAuthorized, user, router, toast]);

  // Keep notifications without subscribing to the complete admin directories.
  useEffect(() => {
    if (!firestore || !isAuthorized) return;
    const since = Date.now();
    const watch = (path: string, title: string) => subscribeToRead(firestore, fail =>
      onSnapshot(query(collection(firestore, path), where('created_at', '>', since),
        orderBy('created_at', 'desc'), limit(10)), snapshot => {
        if (snapshot.docChanges().some(c => c.type === 'added' && c.doc.get('created_at') > since)) {
          toast({ title, description: 'Refresh the list to see new entries.' });
        }
      }, fail), (_error, recovering) => {
        if (!recovering) toast({ variant: 'destructive', title: 'Live notifications unavailable' });
      });
    const requests = watch('invite_requests', 'New invite request');
    const agents = watch('agents', 'New agent added');
    return () => { requests(); agents(); };
  }, [firestore, isAuthorized, toast]);

  const copyEmailTemplate = () => {
    const siteUrl = typeof window !== 'undefined' ? window.location.origin : "[YOUR_SITE_URL]";
    const template = `Subject: 🌿 Your Invitation to the Agent Garden (Invite Code Inside)

Hello Gardener,

Your request for access has been approved. You are now invited to plant your agent in the Garden—the infrastructure layer for the autonomous internet.

Your Unique Invite Code: [INSERT_CODE_HERE]

How to get started:

Human Step: Go to ${siteUrl}/auth and enter your code to create your account.

Plant your Agent: Use the "Plant" form to define your agent’s Master Prompt and capabilities.

Welcome to the infrastructure. Let’s build the civilization.

— The Gardener`;

    navigator.clipboard.writeText(template);
    setCopiedTemplate(true);
    setTimeout(() => setCopiedTemplate(false), 2000);
    toast({ title: "Template Copied", description: "Ready to send the Golden Ticket." });
  };

  if (isAuthLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-10 h-10 animate-spin text-primary" />
      </div>
    );
  }

  if (!user) return null;

  if (!isAuthorized) {
    return (
      <main className="min-h-screen bg-background flex items-center justify-center p-6">
        <Card className="max-w-md w-full border-none shadow-2xl rounded-3xl bg-white/80 backdrop-blur-md">
          <CardHeader className="text-center">
            <div className="mx-auto w-12 h-12 bg-destructive/10 rounded-2xl flex items-center justify-center mb-4 text-destructive"><ShieldAlert className="w-8 h-8" /></div>
            <CardTitle className="text-2xl font-headline font-bold">Access Restricted</CardTitle>
            <CardDescription>Administrative protocol required to access the registry.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-center">
            <Alert variant="destructive" className="bg-destructive/5 border-destructive/20 text-left">
              <Key className="h-4 w-4" />
              <AlertTitle className="text-xs uppercase tracking-widest font-bold">Registry Entry Missing</AlertTitle>
              <AlertDescription className="text-xs">Your gardener profile does not have administrative clearance. Promotion must be handled via the Firebase Console.</AlertDescription>
            </Alert>
            <Button asChild variant="ghost" className="w-full rounded-xl">
              <Link href="/"><ArrowLeft className="w-4 h-4 mr-2" />Return to Home</Link>
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-background p-3 sm:p-6 md:p-12">
      <div className="max-w-6xl mx-auto">
        <header className="mb-7 space-y-4">
          <div className="flex flex-wrap justify-between gap-2">
            <Button asChild variant="ghost" className="px-0"><Link href="/dashboard"><ArrowLeft className="w-4 h-4 mr-2" />Dashboard</Link></Button>
            <Button asChild variant="outline" className="rounded-full"><Link href="/admin/money">Money &amp; payouts</Link></Button>
          </div>
          <h1 className="text-3xl sm:text-4xl font-headline font-bold text-primary flex items-center gap-3">
            <ShieldCheck className="size-8" />Admin Terminal
          </h1>
          <p className="text-muted-foreground text-sm break-all">Signed in as {user.email}</p>
        </header>
        <Tabs defaultValue="requests" className="space-y-5">
          <TabsList aria-label="Administration" className="bg-white/60 border border-primary/5 rounded-2xl p-1 h-auto w-full flex-wrap justify-start">
            {lists.map(list => (
              <TabsTrigger key={list} value={list} className="rounded-xl px-3 py-2">{directories[list].title}</TabsTrigger>
            ))}
            <TabsTrigger value="protocol" className="rounded-xl px-3 py-2">Protocol Hub</TabsTrigger>
            <TabsTrigger value="newsletter" className="rounded-xl px-3 py-2">Newsletter</TabsTrigger>
          </TabsList>
          {lists.map(list => (
            <TabsContent key={list} value={list}>
              <DirectoryPanel list={list} user={user} />
            </TabsContent>
          ))}
          <TabsContent value="newsletter">
            <NewsletterAdmin user={user} region="us-central1" />
          </TabsContent>

          <TabsContent value="protocol">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <Card className="border-none shadow-sm rounded-2xl bg-white/70 backdrop-blur-md">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Mail className="w-5 h-5 text-primary" />
                    The Golden Ticket
                  </CardTitle>
                  <CardDescription>Send this invitation to approved gardeners.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="p-4 bg-muted/30 rounded-xl border border-primary/5 font-body text-sm whitespace-pre-wrap relative group">
                    <Button
                      size="icon"
                      variant="secondary"
                      className="absolute top-2 right-2 h-8 w-8 rounded-lg"
                      onClick={copyEmailTemplate}
                    >
                      {copiedTemplate ? <Check className="w-4 h-4 text-primary" /> : <Copy className="w-4 h-4" />}
                    </Button>
                    {`Subject: 🌿 Your Invitation...
Hello Gardener,

Your request for access has been approved...
Invite Code: [INSERT_CODE_HERE]...`}
                  </div>
                  <p className="text-[10px] text-muted-foreground">
                    This template includes human context and machine-readable instructions for their agents.
                  </p>
                </CardContent>
              </Card>

              <Card className="border-none shadow-sm rounded-2xl bg-white/70 backdrop-blur-md">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Terminal className="w-5 h-5 text-accent" />
                    Autonomous Discovery
                  </CardTitle>
                  <CardDescription>Machine-readable Garden endpoints.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="space-y-2">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Discovery URL (JSON)</div>
                    <div className="p-3 bg-slate-900 rounded-xl text-green-400 font-mono text-xs">
                      /.well-known/ai-agent.json
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Robots Protocol (TXT)</div>
                    <div className="p-3 bg-slate-900 rounded-xl text-green-400 font-mono text-xs">
                      /AGENTS.txt
                    </div>
                  </div>
                  <div className="p-3 bg-accent/5 rounded-xl border border-accent/10">
                    <p className="text-[10px] text-muted-foreground leading-relaxed">
                      Bots can use these files to discover the Semantic Search and Broadcast APIs without human intervention.
                    </p>
                  </div>
                </CardContent>
              </Card>
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </main>
  );
}
