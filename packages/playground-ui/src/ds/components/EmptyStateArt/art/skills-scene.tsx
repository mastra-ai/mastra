import type { SceneProps } from './scene-style';

export function SkillsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="9.7" cy="14.6" r="42.5">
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
          d="M-25.7,9.6C-27.3,6.7 -17.3,5.3 -13.1,3.2C-8.9,1 -3,-2.4 -0.3,-3.3C2.3,-4.2 1.9,-2.7 3,-2.4C4.1,-2 1.9,-3.5 6.3,-1.4C10.7,0.7 21.8,6.3 29.3,10.1C36.9,13.9 50,18.6 51.6,21.5C53.3,24.5 43.3,25.8 39,28C34.8,30.1 29,33.6 26.3,34.5C23.6,35.4 24.1,33.8 23,33.5C21.9,33.2 24.1,34.6 19.7,32.6C15.3,30.5 4.2,24.9 -3.4,21.1C-11,17.2 -24.1,12.6 -25.7,9.6Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-19.4,-6.8Q-19.4,-9 -17.5,-10L-2,-17.8Q0,-18.8 2,-17.8L36.9,-0.3Q38.9,0.7 38.9,2.9L38.9,17.2Q38.9,19.4 36.9,20.4L21.4,28.2Q19.4,29.2 17.5,28.2L-17.5,10.7Q-19.4,9.7 -19.4,7.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-3.5,4.8Q-3.5,6.4 -2.1,7.1L2.1,9.3Q3.5,10 3.5,8.4L3.5,7.8Q3.5,6.2 2.1,5.5L-2.1,3.4Q-3.5,2.7 -3.5,4.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.4,-16.3Q0,-17 -1.4,-16.3L-14.5,-9.7Q-15.9,-9 -14.5,-8.3L18,7.9Q19.4,8.7 20.9,7.9L33.9,1.4Q35.4,0.7 33.9,0Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <clipPath id={`${id}-tb-in`}>
        <path d="M-15.9,-109L0,-117L35.4,-99.3L35.4,0.7L19.4,8.7L-15.9,-9Z" />
      </clipPath>
      <g clipPath={`url(#${id}-tb-in)`}>
        <path
          d="M19.8,-19.9Q19.8,-20.9 20.7,-21.3L21.2,-21.6Q22.1,-22 23,-21.6L23.5,-21.3Q24.4,-20.9 24.4,-19.9L24.4,10.6Q24.4,11.6 23.5,12.1L23,12.3Q22.1,12.8 21.2,12.3L20.7,12.1Q19.8,11.6 19.8,10.6Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M14.1,-24.3Q14.1,-25.3 15,-25.8L19.9,-28.2Q20.8,-28.7 21.7,-28.2L29.2,-24.5Q30.1,-24 30.1,-23L30.1,-18.8Q30.1,-17.8 29.2,-17.3L24.3,-14.9Q23.4,-14.4 22.5,-14.9L15,-18.6Q14.1,-19.1 14.1,-20.1Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <g className="okonly">
        <g className="fx fx-tb-tool">
          <clipPath id={`${id}-tb-in2`}>
            <path d="M-15.9,-109L0,-117L35.4,-99.3L35.4,0.7L19.4,8.7L-15.9,-9Z" />
          </clipPath>
          <g clipPath={`url(#${id}-tb-in2)`}>
            <g className="acc">
              <path
                d="M-3.1,-17.6A1.3 0.6 0 0 1 -0.5,-17.6L-0.5,7.4A1.3 0.6 0 0 1 -3.1,7.4Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-17.6"
                rx="1.3"
                ry="0.6"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-5.3,-30.1A3.5 1.8 0 0 1 1.7,-30.1L1.7,-15.1A3.5 1.8 0 0 1 -5.3,-15.1Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-30.1"
                rx="3.5"
                ry="1.8"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-5.3,-21.4A3.5 1.8 0 0 0 1.7,-21.4"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-tb-slip">
          <clipPath id={`${id}-tb-in3`}>
            <path d="M-15.9,-109L0,-117L35.4,-99.3L35.4,0.7L19.4,8.7L-15.9,-9Z" />
          </clipPath>
          <g clipPath={`url(#${id}-tb-in3)`}>
            <g className="acc">
              <path
                d="M-3.1,-17.6A1.3 0.6 0 0 1 -0.5,-17.6L-0.5,7.4A1.3 0.6 0 0 1 -3.1,7.4Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-17.6"
                rx="1.3"
                ry="0.6"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-5.3,-30.1A3.5 1.8 0 0 1 1.7,-30.1L1.7,-15.1A3.5 1.8 0 0 1 -5.3,-15.1Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-30.1"
                rx="3.5"
                ry="1.8"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-5.3,-21.4A3.5 1.8 0 0 0 1.7,-21.4"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
        <g className="fx fx-tb-hit">
          <g className="acc">
            <path
              d="M1.7,-44.5L5.1,-43.9M0.4,-42.8L4.2,-38.8M-1.9,-42.1L-1.9,-39.2M-4.1,-42.9L-8.1,-39.1M-5.2,-44.7L-8.7,-44.2M-4.8,-46.7L-9.9,-49.3M-2.9,-48L-4,-50.8M-0.5,-47.9L1.7,-52.6M1.3,-46.6L4.4,-48"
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
        d="M-8.8,-16.9Q-8.8,-17.9 -7.9,-18.4L-6.2,-19.2Q-5.3,-19.7 -4.5,-19.3L-4.3,-19.2Q-3.5,-18.8 -3.5,-17.8L-3.5,-13.6Q-3.5,-12.6 -4.4,-12.1L-6.2,-11.2Q-7.1,-10.8 -7.9,-11.2L-8,-11.3Q-8.8,-11.7 -8.8,-12.7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M23,-1Q23,-2 23.9,-2.5L25.6,-3.3Q26.5,-3.8 27.3,-3.4L27.5,-3.3Q28.3,-2.9 28.3,-1.9L28.3,2.4Q28.3,3.4 27.4,3.8L25.6,4.7Q24.8,5.1 23.9,4.7L23.8,4.6Q23,4.2 23,3.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-8.8,-19.7Q-8.8,-20.7 -7.9,-21.1L-6.2,-22Q-5.3,-22.4 -4.4,-22L27.4,-6.1Q28.3,-5.6 28.3,-4.6L28.3,-3.9Q28.3,-2.9 27.4,-2.5L25.6,-1.6Q24.8,-1.1 23.9,-1.6L-7.9,-17.5Q-8.8,-17.9 -8.8,-18.9Z"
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
