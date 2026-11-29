import spec from './spec.json';

export const dynamic = 'force-static';

export function GET() {
  return Response.json(spec);
}
