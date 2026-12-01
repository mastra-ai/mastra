import type { SceneProps } from './scene-style';

export function PromptsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="-4.9" cy="20.6" r="54.8">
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
          d="M-47.8,19C-50.4,16.5 -43.3,16.7 -41,15.5C-38.7,14.4 -38.1,13.9 -34.2,12C-30.2,10.2 -22.9,6.8 -17.2,4.2C-11.5,1.7 -3.4,-2.3 0,-3.4C3.5,-4.5 2.3,-2.8 3.4,-2.4C4.5,-2.1 2.5,-3.4 6.7,-1.4C10.9,0.6 21.3,6 28.5,9.6C35.6,13.3 49.5,17.1 49.9,20.6C50.2,24 37,27.1 30.5,30.4C24,33.7 14.7,38.5 10.9,40.4C7.1,42.4 8.6,41.6 7.5,42.2C6.3,42.7 5.1,43.7 4,43.9C2.9,44 1.8,43.2 0.7,42.9C-0.5,42.5 1.7,44 -2.7,41.9C-7,39.8 -18,34.2 -25.5,30.4C-33,26.5 -45.2,21.4 -47.8,19Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-24.8,7.1Q-24.8,4.9 -22.8,3.9L-2,-6.5Q0,-7.5 2,-6.5L35.2,10.1Q37.1,11.1 37.1,13.3L37.1,16.4Q37.1,18.6 35.2,19.5L14.3,30Q12.4,30.9 10.4,30L-22.8,13.4Q-24.8,12.4 -24.8,10.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M35.4,11.9L14.1,22.6Q12.4,23.4 10.6,22.6L-23,5.8"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.4,-4.6Q0,-5.3 -1.4,-4.6L-7.9,-1.4Q-9.3,-0.6 -7.9,0.1L-1.9,3.1Q-0.4,3.8 1,3.1L7.4,-0.2Q8.8,-0.9 7.4,-1.6Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M13.4,1.4Q11.9,0.7 10.5,1.4L4.1,4.6Q2.7,5.3 4.1,6L10.1,9Q11.5,9.7 12.9,9L19.3,5.8Q20.8,5.1 19.3,4.4Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M25.3,7.4Q23.9,6.6 22.4,7.4L16,10.6Q14.6,11.3 16,12L22,15Q23.4,15.7 24.9,15L31.3,11.8Q32.7,11.1 31.3,10.3Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-9.6,1Q-11.1,0.2 -12.5,1L-18.9,4.2Q-20.3,4.9 -18.9,5.6L-12.9,8.6Q-11.5,9.3 -10.1,8.6L-3.6,5.4Q-2.2,4.7 -3.6,3.9Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M2.3,6.9Q0.9,6.2 -0.5,6.9L-7,10.1Q-8.4,10.8 -7,11.6L-1,14.5Q0.4,15.3 1.9,14.5L8.3,11.3Q9.7,10.6 8.3,9.9Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14.2,12.9Q12.8,12.2 11.4,12.9L5,16.1Q3.5,16.8 5,17.5L10.9,20.5Q12.4,21.2 13.8,20.5L20.2,17.3Q21.7,16.6 20.2,15.9Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-6.4,-5.9Q-6.4,-6.6 -5.7,-6.9L-2.6,-8.5Q-1.9,-8.8 -1.3,-8.5L1.3,-7.2Q1.9,-6.8 1.9,-6.1L1.9,1.2Q1.9,1.9 1.3,2.2L-1.8,3.8Q-2.5,4.1 -3.1,3.8L-5.7,2.5Q-6.4,2.2 -6.4,1.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2,-7.7L-4.2,-6.6M-1.1,-7.2L-3.3,-6.2"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2.3,-3.8Q-2.3,-4.5 -1.7,-4.9L1.5,-6.4Q2.1,-6.8 2.7,-6.4L5.4,-5.1Q6,-4.8 6,-4.1L6,3.2Q6,3.9 5.4,4.3L2.2,5.8Q1.6,6.2 1,5.8L-1.7,4.5Q-2.3,4.2 -2.3,3.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M2,-5.6L-0.1,-4.6M2.9,-5.2L0.8,-4.1"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M5.6,0.1Q5.6,-0.6 6.2,-0.9L9.4,-2.5Q10,-2.8 10.6,-2.5L13.3,-1.2Q13.9,-0.9 13.9,-0.2L13.9,7.2Q13.9,7.9 13.3,8.2L10.1,9.8Q9.5,10.1 8.8,9.8L6.2,8.5Q5.6,8.1 5.6,7.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M9.9,-1.7L7.8,-0.7M10.8,-1.3L8.7,-0.2"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M9.6,2.1Q9.6,1.4 10.3,1.1L13.4,-0.5Q14.1,-0.8 14.7,-0.5L17.3,0.8Q17.9,1.2 17.9,1.9L17.9,9.2Q17.9,9.9 17.3,10.2L14.2,11.8Q13.5,12.1 12.9,11.8L10.3,10.5Q9.6,10.2 9.6,9.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14,0.3L11.8,1.4M14.9,0.8L12.7,1.8"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M17.5,6.1Q17.5,5.4 18.1,5L21.3,3.5Q21.9,3.1 22.5,3.5L25.2,4.8Q25.8,5.1 25.8,5.8L25.8,13.1Q25.8,13.8 25.2,14.2L22,15.7Q21.4,16.1 20.8,15.7L18.1,14.4Q17.5,14.1 17.5,13.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M21.8,4.3L19.7,5.3M22.7,4.7L20.6,5.8"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M21.6,8.1Q21.6,7.4 22.2,7.1L25.4,5.5Q26,5.2 26.6,5.5L29.3,6.8Q29.9,7.1 29.9,7.8L29.9,15.2Q29.9,15.9 29.3,16.2L26.1,17.8Q25.5,18.1 24.8,17.8L22.2,16.5Q21.6,16.1 21.6,15.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M25.9,6.3L23.8,7.3M26.8,6.7L24.7,7.8"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-17.4,-0.4Q-17.4,-1.1 -16.8,-1.4L-13.6,-2.9Q-13,-3.3 -12.4,-2.9L-9.7,-1.6Q-9.1,-1.3 -9.1,-0.6L-9.1,6.7Q-9.1,7.4 -9.7,7.7L-12.9,9.3Q-13.5,9.6 -14.2,9.3L-16.8,8Q-17.4,7.7 -17.4,7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-13.1,-2.2L-15.2,-1.1M-12.2,-1.7L-14.3,-0.7"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-13.3,1.7Q-13.3,1 -12.7,0.7L-9.6,-0.9Q-8.9,-1.2 -8.3,-0.9L-5.7,0.4Q-5,0.7 -5,1.4L-5,8.8Q-5,9.5 -5.7,9.8L-8.8,11.4Q-9.5,11.7 -10.1,11.4L-12.7,10Q-13.3,9.7 -13.3,9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-9,-0.1L-11.1,0.9M-8.1,0.3L-10.3,1.4"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-5.5,5.6Q-5.5,4.9 -4.9,4.6L-1.7,3Q-1.1,2.7 -0.4,3L2.2,4.3Q2.8,4.6 2.8,5.3L2.8,12.7Q2.8,13.4 2.2,13.7L-1,15.3Q-1.6,15.6 -2.2,15.3L-4.9,14Q-5.5,13.7 -5.5,13Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.1,3.8L-3.3,4.9M-0.3,4.3L-2.4,5.3"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.4,7.6Q-1.4,6.9 -0.8,6.6L2.4,5.1Q3,4.7 3.6,5.1L6.3,6.4Q6.9,6.7 6.9,7.4L6.9,14.7Q6.9,15.4 6.3,15.7L3.1,17.3Q2.5,17.6 1.8,17.3L-0.8,16Q-1.4,15.7 -1.4,15Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M2.9,5.8L0.8,6.9M3.8,6.3L1.7,7.3"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M6.5,11.6Q6.5,10.9 7.1,10.6L10.2,9Q10.9,8.7 11.5,9L14.1,10.3Q14.8,10.6 14.8,11.3L14.8,18.7Q14.8,19.4 14.1,19.7L11,21.3Q10.3,21.6 9.7,21.3L7.1,19.9Q6.5,19.6 6.5,18.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M10.8,9.8L8.7,10.8M11.7,10.2L9.5,11.3"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-41.5,17.6Q-41.5,16.5 -39.6,15.5L-35.6,13.5Q-33.6,12.5 -31.6,13.5L3.3,31Q5.3,32 5.3,33.1L5.3,33.3Q5.3,34.5 3.3,35.5L-0.7,37.5Q-2.7,38.5 -4.6,37.5L-39.6,20Q-41.5,19 -41.5,17.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M3.5,32.9L-0.9,35.1Q-2.7,36 -4.4,35.1L-39.8,17.4"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-41.5,6.3Q-41.5,5.3 -40.7,4.8L-34.5,1.7Q-33.6,1.3 -32.8,1.7L-32.6,1.8Q-31.8,2.2 -31.8,3.2L-31.8,12.4Q-31.8,13.4 -32.7,13.9L-38.9,16.9Q-39.8,17.4 -40.6,17L-40.7,16.9Q-41.5,16.5 -41.5,15.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-33.1,8.5Q-33.1,7.8 -32.5,7.5L-32.4,7.4Q-31.8,7.2 -31.2,7.5L4.7,25.4Q5.3,25.7 5.3,26.4L5.3,31.3Q5.3,32 4.7,32.3L4.6,32.3Q4.1,32.6 3.4,32.3L-32.4,14.3Q-33.1,14 -33.1,13.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-37.8,8.7Q-37.8,8 -37.2,7.7L-34,6.1Q-33.4,5.8 -32.8,6.1L-30.2,7.4Q-29.5,7.8 -29.5,8.5L-29.5,15.8Q-29.5,16.5 -30.2,16.8L-33.3,18.4Q-33.9,18.7 -34.6,18.4L-37.2,17.1Q-37.8,16.8 -37.8,16.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-33.5,6.9L-35.6,8M-32.6,7.4L-34.7,8.4"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-33.8,10.8Q-33.8,10.1 -33.1,9.7L-30,8.2Q-29.3,7.8 -28.7,8.2L-26.1,9.5Q-25.5,9.8 -25.5,10.5L-25.5,17.8Q-25.5,18.5 -26.1,18.9L-29.3,20.4Q-29.9,20.7 -30.5,20.4L-33.1,19.1Q-33.8,18.8 -33.8,18.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-29.4,8.9L-31.6,10M-28.6,9.4L-30.7,10.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-29.7,12.8Q-29.7,12.1 -29.1,11.8L-25.9,10.2Q-25.3,9.9 -24.7,10.2L-22,11.5Q-21.4,11.8 -21.4,12.5L-21.4,19.9Q-21.4,20.6 -22,20.9L-25.2,22.5Q-25.8,22.8 -26.4,22.5L-29.1,21.2Q-29.7,20.8 -29.7,20.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-25.4,11L-27.5,12M-24.5,11.4L-26.6,12.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-25.6,14.8Q-25.6,14.1 -25,13.8L-21.8,12.2Q-21.2,11.9 -20.6,12.2L-18,13.5Q-17.3,13.9 -17.3,14.6L-17.3,21.9Q-17.3,22.6 -18,22.9L-21.1,24.5Q-21.7,24.8 -22.4,24.5L-25,23.2Q-25.6,22.9 -25.6,22.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-21.3,13L-23.4,14.1M-20.4,13.5L-22.5,14.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <g className="fx fx-pt-block">
          <g className="acc">
            <path
              d="M10.5,13.6Q10.5,12.9 11.1,12.6L14.3,11Q14.9,10.7 15.6,11L18.2,12.3Q18.8,12.6 18.8,13.3L18.8,20.7Q18.8,21.4 18.2,21.7L15,23.3Q14.4,23.6 13.8,23.3L11.1,22Q10.5,21.7 10.5,21Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M14.9,11.8L12.7,12.9M15.7,12.3L13.6,13.3"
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
      <g className="fail">
        <g className="fx fx-pt-jam">
          <g className="acc">
            <path
              d="M10.5,13.6Q10.5,12.9 11.1,12.6L14.3,11Q14.9,10.7 15.6,11L18.2,12.3Q18.8,12.6 18.8,13.3L18.8,20.7Q18.8,21.4 18.2,21.7L15,23.3Q14.4,23.6 13.8,23.3L11.1,22Q10.5,21.7 10.5,21Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M14.9,11.8L12.7,12.9M15.7,12.3L13.6,13.3"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-pt-hit">
          <g className="acc">
            <path
              d="M-15.9,18.1L-12.5,18.7M-17.2,19.9L-13.4,23.9M-19.4,20.5L-19.5,23.5M-21.7,19.8L-25.6,23.6M-22.8,18L-26.3,18.4M-22.3,16L-27.5,13.3M-20.5,14.7L-21.6,11.9M-18.1,14.8L-15.9,10M-16.3,16.1L-13.2,14.7"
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
