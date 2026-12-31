import type { SceneProps } from './scene-style';
import './datasets-scene.css';

export function DatasetsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="9.7" cy="15.5" r="44.2">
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
          d="M-27.5,10.5C-29.1,7.4 -18.5,5.9 -14,3.6C-9.5,1.3 -3.2,-2.3 -0.3,-3.3C2.5,-4.3 1.9,-2.7 3,-2.4C4.1,-2 1.7,-3.5 6.3,-1.4C10.8,0.8 22.4,6.6 30.2,10.6C38.1,14.5 51.8,19.3 53.4,22.4C55,25.5 44.4,27 39.9,29.3C35.4,31.6 29.1,35.3 26.3,36.3C23.5,37.3 24.1,35.6 23,35.3C21.9,35 24.2,36.5 19.7,34.3C15.1,32.2 3.6,26.4 -4.3,22.4C-12.1,18.4 -25.9,13.6 -27.5,10.5Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-0.9,1.6A1.8 0.9 0 0 1 2.7,1.6L2.7,3.1A1.8 0.9 0 0 1 -0.9,3.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="0.9"
        cy="1.6"
        rx="1.8"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-16.8,9.6A1.8 0.9 0 0 1 -13.2,9.6L-13.2,11.1A1.8 0.9 0 0 1 -16.8,11.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="-15"
        cy="9.6"
        rx="1.8"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M32.7,18.4A1.8 0.9 0 0 1 36.3,18.4L36.3,19.9A1.8 0.9 0 0 1 32.7,19.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="34.5"
        cy="18.4"
        rx="1.8"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M16.8,26.3A1.8 0.9 0 0 1 20.4,26.3L20.4,27.8A1.8 0.9 0 0 1 16.8,27.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="18.6"
        cy="26.3"
        rx="1.8"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-21.2,1.6Q-21.2,-0.6 -19.2,-1.6L-2,-10.3Q0,-11.3 2,-10.3L38.7,8.1Q40.7,9.1 40.7,11.3L40.7,16.6Q40.7,18.8 38.7,19.8L21.4,28.5Q19.4,29.4 17.5,28.5L-19.2,10.1Q-21.2,9.1 -21.2,6.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-19.8,2.8L18,21.7"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M39.2,12.5L20.9,21.7"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-6.2,13.3Q-6.2,14.9 -4.8,15.6L3,19.5Q4.4,20.2 4.4,18.6L4.4,17.8Q4.4,16.2 3,15.5L-4.8,11.6Q-6.2,10.9 -6.2,12.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-5.1,13.5Q-5.1,14.4 -3.7,15.1L1.9,17.9Q3.4,18.6 3.4,17.7L3.4,17.6Q3.4,16.6 1.9,15.9L-3.7,13.1Q-5.1,12.4 -5.1,13.3Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx="-5.6" cy="13.2" r="0.4" fill="var(--line)" />
      <circle cx="3.8" cy="17.9" r="0.4" fill="var(--line)" />
      <path
        d="M1.4,-8.8Q0,-9.5 -1.4,-8.8L-16.2,-1.4Q-17.7,-0.6 -16.2,0.1L18,17.2Q19.4,17.9 20.9,17.2L35.7,9.8Q37.1,9.1 35.7,8.4Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <clipPath id={`${id}-dc-in0`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in0)`}>
        <path
          d="M-14.1,-9.3Q-14.1,-9.8 -13.7,-10L1.3,-17.5Q1.8,-17.7 2,-17.6L2.1,-17.6Q2.3,-17.4 2.3,-16.9L2.3,0.8Q2.3,1.3 1.9,1.5L-13.2,9Q-13.6,9.3 -13.9,9.1L-13.9,9.1Q-14.1,9 -14.1,8.5Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M0.5,-12.8L-0.2,-12.5M-7.2,-8.9L-8,-8.6"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in1`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in1)`}>
        <path
          d="M-11,-7.7Q-11,-8.2 -10.5,-8.4L4.5,-15.9Q5,-16.1 5.2,-16L5.2,-16Q5.5,-15.9 5.5,-15.4L5.5,2.4Q5.5,2.9 5,3.1L-10,10.6Q-10.4,10.8 -10.7,10.7L-10.7,10.7Q-11,10.6 -11,10.1Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M3.7,-11.2L3,-10.9M-4.1,-7.3L-4.8,-7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in2`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in2)`}>
        <path
          d="M-7.8,-6.1Q-7.8,-6.6 -7.3,-6.8L7.7,-14.3Q8.1,-14.5 8.4,-14.4L8.4,-14.4Q8.7,-14.3 8.7,-13.8L8.7,4Q8.7,4.5 8.2,4.7L-6.8,12.2Q-7.2,12.4 -7.5,12.3L-7.5,12.3Q-7.8,12.2 -7.8,11.7Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M6.9,-9.6L6.2,-9.3M-0.9,-5.7L-1.6,-5.4"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in3`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in3)`}>
        <path
          d="M-4.6,-4.5Q-4.6,-5 -4.1,-5.2L10.9,-12.7Q11.3,-12.9 11.6,-12.8L11.6,-12.8Q11.8,-12.7 11.8,-12.2L11.8,5.6Q11.8,6.1 11.4,6.3L-3.6,13.8Q-4.1,14 -4.3,13.9L-4.4,13.9Q-4.6,13.8 -4.6,13.3Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M10.1,-8L9.4,-7.7M2.3,-4.2L1.6,-3.8"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in4`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in4)`}>
        <path
          d="M-1.4,-2.9Q-1.4,-3.4 -1,-3.6L14.1,-11.1Q14.5,-11.3 14.7,-11.2L14.8,-11.2Q15,-11.1 15,-10.6L15,7.2Q15,7.7 14.6,7.9L-0.4,15.4Q-0.9,15.6 -1.1,15.5L-1.2,15.5Q-1.4,15.4 -1.4,14.9Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M13.3,-6.4L12.6,-6.1M5.5,-2.6L4.8,-2.2"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in5`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in5)`}>
        <path
          d="M1.8,-1.3Q1.8,-1.8 2.2,-2L17.2,-9.5Q17.7,-9.8 17.9,-9.6L18,-9.6Q18.2,-9.5 18.2,-9L18.2,8.8Q18.2,9.3 17.8,9.5L2.7,17Q2.3,17.2 2.1,17.1L2,17.1Q1.8,16.9 1.8,16.4Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M16.4,-4.9L15.7,-4.5M8.7,-1L8,-0.6"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in6`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in6)`}>
        <path
          d="M5,0.3Q5,-0.2 5.4,-0.4L20.4,-7.9Q20.9,-8.2 21.1,-8L21.2,-8Q21.4,-7.9 21.4,-7.4L21.4,10.3Q21.4,10.8 20.9,11.1L5.9,18.6Q5.5,18.8 5.2,18.7L5.2,18.7Q5,18.5 5,18Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M19.6,-3.3L18.9,-2.9M11.8,0.6L11.1,1"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in7`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in7)`}>
        <g className="okonly">
          <g className="fx fx-dc-card">
            <g className="acc">
              <path
                d="M8.1,1.9Q8.1,1.4 8.6,1.2L23.6,-6.4Q24,-6.6 24.3,-6.5L24.3,-6.4Q24.6,-6.3 24.6,-5.8L24.6,11.9Q24.6,12.4 24.1,12.7L9.1,20.2Q8.7,20.4 8.4,20.3L8.4,20.3Q8.1,20.1 8.1,19.6Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <g className="fx fx-dc-row0">
                <path
                  d="M22.8,-1.7L22.1,-1.3M15,2.2L14.3,2.6"
                  fill="none"
                  stroke="var(--line)"
                  strokeWidth="1"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
              <g className="fx fx-dc-row1">
                <path
                  d="M22.8,1.4L22.1,1.8M15,5.3L14.3,5.7"
                  fill="none"
                  stroke="var(--line)"
                  strokeWidth="1"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
              <g className="fx fx-dc-row2">
                <path
                  d="M22.8,4.6L22.1,4.9M15,8.5L14.3,8.8"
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
        </g>
        <g className="fail">
          <g className="fx fx-dc-low">
            <g className="acc">
              <path
                d="M8.1,11.3Q8.1,10.8 8.6,10.5L23.6,3Q24,2.8 24.3,2.9L24.3,2.9Q24.6,3.1 24.6,3.6L24.6,11.9Q24.6,12.4 24.1,12.7L9.1,20.2Q8.7,20.4 8.4,20.3L8.4,20.3Q8.1,20.1 8.1,19.6Z"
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
      </g>
      <clipPath id={`${id}-dc-in8`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in8)`}>
        <path
          d="M11.3,3.5Q11.3,3 11.8,2.7L26.8,-4.8Q27.2,-5 27.5,-4.9L27.5,-4.8Q27.8,-4.7 27.8,-4.2L27.8,13.5Q27.8,14 27.3,14.3L12.3,21.8Q11.8,22 11.6,21.9L11.6,21.8Q11.3,21.7 11.3,21.2Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M26,-0.1L25.3,0.3M18.2,3.8L17.5,4.2"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in9`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in9)`}>
        <path
          d="M14.5,5.1Q14.5,4.6 14.9,4.3L30,-3.2Q30.4,-3.4 30.7,-3.3L30.7,-3.2Q30.9,-3.1 30.9,-2.6L30.9,15.1Q30.9,15.6 30.5,15.8L15.5,23.4Q15,23.6 14.8,23.5L14.7,23.4Q14.5,23.3 14.5,22.8Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M29.2,1.5L28.5,1.9M21.4,5.4L20.7,5.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-dc-in10`}>
        <path d="M-17.7,-100.6L0,-109.5L37.1,-90.9L37.1,9.1L19.4,17.9L-17.7,-0.6Z" />
      </clipPath>
      <g clipPath={`url(#${id}-dc-in10)`}>
        <path
          d="M17.7,6.7Q17.7,6.2 18.1,5.9L33.1,-1.6Q33.6,-1.8 33.8,-1.7L33.9,-1.7Q34.1,-1.5 34.1,-1L34.1,16.7Q34.1,17.2 33.7,17.4L18.7,24.9Q18.2,25.2 18,25L17.9,25Q17.7,24.9 17.7,24.4Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M32.4,3.1L31.6,3.5M24.6,7L23.9,7.3"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <g className="fail">
        <g className="fx fx-dc-tear">
          <g className="acc">
            <path
              d="M8.1,1.9Q8.1,1.4 8.6,1.2L23.6,-6.4Q24,-6.6 24.3,-6.5L24.3,-6.4Q24.6,-6.3 24.6,-5.8L24.6,2.6Q24.6,3.1 24.1,3.3L9.1,10.8Q8.7,11 8.4,10.9L8.4,10.9Q8.1,10.8 8.1,10.3Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-dc-hit">
          <g className="acc">
            <path
              d="M19.5,-7.6L22.9,-7M18.3,-5.9L22,-1.9M16,-5.2L15.9,-2.3M13.8,-6L9.8,-2.2M12.6,-7.8L9.2,-7.3M13.1,-9.8L8,-12.4M15,-11.1L13.9,-13.9M17.4,-11L19.6,-15.7M19.2,-9.7L22.2,-11.1"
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
    </>
  );
}
