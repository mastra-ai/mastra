import type { SceneProps } from './scene-style';

export function ScorersScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="12.4" cy="12.4" r="38.4">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm0`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg0)`} />
        </mask>
      </defs>
      <g className="ground">
        <path
          mask={`url(#${id}-gm0)`}
          d="M-18.6,6.1C-20.7,3.5 -12.6,3 -9.6,1.4C-6.5,-0.1 -2.5,-2.6 -0.4,-3.3C1.7,-3.9 1.8,-2.6 2.9,-2.3C4,-2 1.9,-3.3 6.2,-1.3C10.4,0.7 21.2,6 28.5,9.7C35.8,13.4 47.8,18.1 49.9,20.7C51.9,23.3 43.8,23.8 40.8,25.3C37.8,26.9 33.7,29.4 31.7,30C29.6,30.6 29.5,29.4 28.4,29C27.3,28.7 29.3,30.1 25.1,28.1C20.8,26.1 10.1,20.7 2.8,17C-4.5,13.4 -16.6,8.7 -18.6,6.1Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-12.4,-31.6Q-12.4,-33.8 -10.4,-34.8L-2,-39Q0,-40 2,-39L35.2,-22.4Q37.1,-21.4 37.1,-19.2L37.1,16.4Q37.1,18.6 35.2,19.5L26.7,23.8Q24.8,24.8 22.8,23.8L-10.4,7.2Q-12.4,6.2 -12.4,4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M35.4,-20.6L26.5,-16.1Q24.8,-15.2 23,-16.1L-10.6,-32.9"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-8.8,-1.1Q-8.8,0.5 -7.4,1.2L19.8,14.8Q21.2,15.5 21.2,13.9L21.2,-10.4Q21.2,-12 19.8,-12.7L-7.4,-26.3Q-8.8,-27 -8.8,-25.4Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g transform="matrix(0.884,0.442,0,1.25,6.2,4.2)">
        <path
          d="M-11.6,-3.1L-13.9,-3.7M-11.3,-6.5L-12.5,-7.2M-8.5,-8.5L-10.2,-10.2M-6.5,-11.3L-7.2,-12.5M-3.1,-11.6L-3.7,-13.9M0,-13L0,-14.4M3.1,-11.6L3.7,-13.9M6.5,-11.3L7.2,-12.5M8.5,-8.5L10.2,-10.2M11.3,-6.5L12.5,-7.2M11.6,-3.1L13.9,-3.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-14.9,-4A15.4 15.4 0 0 1 14.9,-4"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M11.8,-9.9A15.4 15.4 0 0 1 14.9,-4M12.7,-10.7A16.6 16.6 0 0 1 16,-4.3"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M5.3,-14.5L6,-16.4"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <g className="okonly">
          <g className="fx gn-ok">
            <g className="acc">
              <path
                d="M-2.5,0L13.4,0"
                fill="none"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
            <circle
              r="1.8"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fail">
          <g className="fx gn-fail">
            <g className="acc">
              <path
                d="M-2.5,0L13.4,0"
                fill="none"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
            <circle
              r="1.8"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-gn-hit">
          <g className="acc">
            <path
              d="M21.1,0.6L24.5,1.1M19.9,2.3L23.6,6.3M17.6,3L17.5,5.9M15.4,2.2L11.4,6M14.2,0.4L10.8,0.8M14.7,-1.6L9.6,-4.2M16.6,-2.9L15.5,-5.7M19,-2.8L21.2,-7.5M20.8,-1.5L23.8,-2.9"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
      <path
        d="M-7.1,-31.2Q-7.1,-31.8 -6.5,-32L-5.8,-32.4Q-5.3,-32.7 -4.8,-32.4L18.9,-20.6Q19.4,-20.3 19.4,-19.7L19.4,-19.4Q19.4,-18.8 18.9,-18.5L18.2,-18.2Q17.7,-17.9 17.1,-18.2L-6.5,-30Q-7.1,-30.3 -7.1,-30.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </>
  );
}
