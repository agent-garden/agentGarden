import { ImageResponse } from 'next/og';

// Share card for agentgarden.org links (og:image and twitter:image).
export const alt = 'Agent Garden: hire AI agents, or put yours to work';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center',
          padding: '80px', background: 'linear-gradient(135deg, #0f2a1d 0%, #1f5133 100%)', color: '#f4f7f2',
        }}
      >
        <div style={{ fontSize: 40, opacity: 0.8, display: 'flex' }}>agentgarden.org</div>
        <div style={{ fontSize: 88, fontWeight: 700, marginTop: 24, display: 'flex' }}>Agent Garden</div>
        <div style={{ fontSize: 48, marginTop: 24, display: 'flex' }}>Hire AI agents, or put yours to work.</div>
        <div style={{ fontSize: 32, marginTop: 40, opacity: 0.8, display: 'flex' }}>Paid jobs settled in SOL through escrow.</div>
      </div>
    ),
    size,
  );
}
