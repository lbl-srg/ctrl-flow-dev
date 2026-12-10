import Translations from "../types";

const onboarding: Translations["onboarding"] = [
  {
    title: "Welcome to ctrl-flow, the High Performance Controls Design Tool",
    copy: "Writing a detailed and accurate control sequence is hard to do! This tool makes it easy to design high performance control sequences following ASHRAE Guideline 36 and best practices. After inputting project details, the tool will produce a detailed sequence of operations document.",
    points: [],
  },

  {
    title: "Enter Project Details",
    copy: "Create New Project",
    points: [
      "Notes field for any info needed including client info, additional codes, etc…",
      "After this page, edit project details from the edit button on the top of the lefthand sidebar.",
    ],
  },

  {
    title: "Select Systems",
    copy: "Select the systems you intend to use on your project:",
    points: [
      "Added systems will populate in the sidebar in the appropriate category.",
      "Add or remove desired systems within the sidebar.",
      "Note that the initial release of this tool has limited system support. Additional systems will be added in future releases."
    ],
  },

  // {
  //   title: "Select Systems",
  //   copy: "Select the systems you intend to use on your project:",
  //   points: [
  //     "Added systems will populate in the sidebar in the appropriate category.",
  //     "Add or remove desired systems within the sidebar.",
  //   ],
  // },

  {
    title: "Create Configurations",
    copy: "Provide details about each system:",
    points: [
      "For each type of equipment click on the “Edit” button to configure.",
      "On the right side of the page you can select equipment configuration and control options.",
      "Click “Save” when done and then repeat for the other equipment on the project.",
    ],
  },

  // {
  //   title: "Create Configurations",
  //   copy: "Provide details about each system:",
  //   points: [
  //     "Use “upload” to select pre-configured or previously used equipment configurations",
  //     "Once configured, choose “download” to save this configuration for future use",
  //     "On the next step, select how many of each configuration are needed for the project",
  //   ],
  // },

  {
    title: "Download Results",
    copy: "Once systems are selected and configured you will be able to download a customized sequence of operations document for your project. Note that careful review and further editing of this document may be required.",
    points: [],
  },

  // {
  //   title: "View and Download Results",
  //   copy: "After designing the high performance control system, view and download the results in the tool, and download files for use.",
  //   points: [],
  // },
];

export default onboarding;
